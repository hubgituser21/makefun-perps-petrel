// HTTP clients: predicted.gg (orders, account) and the public price sources.
// `fetch`, `now` and `sleep` are passed in, so the tests can run them against a simulated venue and clock.

import { COINS, coinOf } from './config.mjs';

const FINAL = new Set(['filled', 'cancelled', 'rejected', 'expired']);
export const isFinal = (order) => FINAL.has(order?.status);

export class HttpError extends Error {
  constructor(status, method, path, data) {
    const reason = data?.details?.reason ?? data?.code ?? '';
    super(`HTTP ${status} ${method} ${path.split('?')[0]} ${reason} ${data?.message ?? ''}`.trim());
    this.status = status;
    this.code = data?.code ?? '';
    this.reason = reason;
    this.details = data?.details ?? {};
  }
}

const waitOf = (res, fallbackMs) => {
  const s = Number(res.headers.get('retry-after'));
  return Number.isFinite(s) && s > 0 ? Math.min(s * 1000, 120_000) : fallbackMs;
};

export class Venue {
  constructor({ baseUrl, key, fetch, now, sleep, log }) {
    Object.assign(this, { baseUrl: baseUrl.replace(/\/+$/, ''), key, fetch, now, sleep, log });
  }

  async once(method, path, body) {
    const res = await this.fetch(this.baseUrl + path, {
      method,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${this.key}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      // A proxy's HTML error page, say: the status speaks for itself.
    }
    return { res, data };
  }

  /** A read, tried again on network trouble, 429 and 5xx. */
  async get(path, tries = 4) {
    let last;
    for (let i = 0; i < tries; i++) {
      let wait = 1000 * 2 ** i;
      let answer = null;
      try {
        answer = await this.once('GET', path);
      } catch (err) {
        last = err;
      }
      if (answer) {
        const { res, data } = answer;
        if (res.ok && data) return data;
        last = new HttpError(res.status, 'GET', path, data);
        if (!res.ok && res.status !== 429 && res.status < 500) throw last;
        wait = waitOf(res, wait);
      }
      if (i < tries - 1) await this.sleep(wait);
    }
    throw last;
  }

  /**
   * Sends one order until the venue has answered it. The same id and the same body every time, so a repeat
   * can never place it twice. Resolves to { ok, order } or { ok: false, reason, details }; the reason is
   * `unknown` when no answer came in time, and then the order must be looked up before anything replaces it.
   */
  async submit(body, patienceMs = 60_000) {
    const deadline = this.now() + patienceMs;
    for (let i = 0; ; i++) {
      let wait = Math.min(15_000, 1000 * 2 ** i);
      try {
        const { res, data } = await this.once('POST', '/v1/orders', body);
        if (res.ok && data?.order) return { ok: true, order: data.order };
        const err = new HttpError(res.status, 'POST', '/v1/orders', data);
        if (res.status === 429 || res.status >= 500) {
          wait = waitOf(res, wait);
          this.log(`order ${body.client_order_id}: ${err.message}; retry in ${Math.round(wait / 1000)}s`);
        } else if (!res.ok) {
          return { ok: false, reason: err.reason || `http_${res.status}`, details: err.details, message: err.message, status: res.status };
        }
      } catch (err) {
        this.log(`order ${body.client_order_id}: ${err.name === 'TimeoutError' ? 'no answer' : err.message}; retry with the same id`);
      }
      if (this.now() + wait > deadline) return { ok: false, reason: 'unknown', details: {}, message: 'no answer in time' };
      await this.sleep(wait);
    }
  }

  order = (id) => this.get(`/v1/orders/${encodeURIComponent(id)}`);

  async findByClientId(clientId) {
    const page = await this.get(`/v1/orders?client_order_id=${encodeURIComponent(clientId)}`);
    return page.items[0] ?? null;
  }

  /** Waits for an order to reach a final state. Returns it as last seen. */
  async settle(id, patienceMs = 15_000) {
    const deadline = this.now() + patienceMs;
    let order = null;
    for (;;) {
      await this.sleep(400);
      try {
        order = await this.order(id);
        if (isFinal(order)) return order;
      } catch (err) {
        this.log(`reading order: ${err.message}`);
      }
      if (this.now() > deadline) return order;
    }
  }

  /** Asks for a cancel and waits until it stands. True when the order is no longer open. */
  async cancel(id) {
    for (let i = 0; i < 4; i++) {
      try {
        const { res, data } = await this.once('DELETE', `/v1/orders/${encodeURIComponent(id)}`);
        if (res.ok || res.status === 409) {
          const order = await this.settle(id, 6000);
          if (isFinal(order)) return true;
        } else if (res.status === 404) {
          return true;
        } else {
          this.log(new HttpError(res.status, 'DELETE', '/v1/orders', data).message);
          await this.sleep(waitOf(res, 1000 * 2 ** i));
        }
      } catch (err) {
        this.log(`cancel: ${err.message}`);
        await this.sleep(1000 * 2 ** i);
      }
    }
    return false;
  }

  /** Every open order of ours. */
  async openOrders() {
    return (await this.get('/v1/orders?status=open&limit=500')).items;
  }

  async positions() {
    const { items } = await this.get('/v1/positions');
    return items
      .filter((p) => Number(p.qty) !== 0)
      .map((p) => {
        const qty = Number(p.qty);
        return {
          symbol: p.symbol,
          coin: coinOf(p.symbol),
          side: Math.sign(qty),
          qty: Math.abs(qty),
          qtyText: String(p.qty).replace(/^-/, ''),
          avg: Number(p.avg_cost),
          mark: p.mark_price === undefined ? null : Number(p.mark_price),
          liquidation: p.liquidation_price === undefined ? null : Number(p.liquidation_price),
          pnl: Number(p.unrealized_pnl ?? 0),
        };
      });
  }

  async account() {
    const a = await this.get('/v1/account');
    const equity = Number(a.equity);
    if (!Number.isFinite(equity)) throw new Error('account answered no equity');
    return { equity, atCost: a.at_cost === true };
  }
}

/** Public market data from Hyperliquid: no key, no account, reads only. */
export class Prices {
  constructor({ url, fetch, now, sleep, log }) {
    Object.assign(this, { url, fetch, now, sleep, log });
    this.at = 0; // when the last good answer came
    this.movedAt = 0; // when BTC's price last differed from the one before
    this.coins = new Map(); // coin -> { mid, funding, volume }
    this.quietUntil = 0;
  }

  async post(body) {
    if (this.now() < this.quietUntil) throw new Error('price source asked us to wait');
    const res = await this.fetch(this.url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    });
    if (res.status === 429) this.quietUntil = this.now() + waitOf(res, 30_000);
    if (!res.ok) throw new Error(`price source HTTP ${res.status}`);
    return res.json();
  }

  async refresh() {
    const [meta, ctxs] = await this.post({ type: 'metaAndAssetCtxs' });
    const next = new Map();
    meta.universe.forEach((u, i) => {
      if (!COINS.includes(u.name) || u.isDelisted) return;
      const c = ctxs[i];
      const mid = Number(c?.midPx ?? c?.markPx);
      if (mid > 0) next.set(u.name, { mid, funding: Number(c.funding) || 0, volume: Number(c.dayNtlVlm) || 0 });
    });
    if (next.size === 0) throw new Error('price source answered no prices');
    const moved = [...next].some(([coin, x]) => x.mid !== this.coins.get(coin)?.mid);
    this.at = this.now();
    if (moved) this.movedAt = this.at;
    this.coins = next;
  }

  /** How old the prices are; a feed that answers but no longer moves is old too. */
  ageMs = () => this.now() - Math.min(this.at, this.movedAt);
  mid = (coin) => this.coins.get(coin)?.mid ?? null;
  funding = (coin) => this.coins.get(coin)?.funding ?? 0;

  async candles(coin, hours = 49) {
    const endTime = this.now();
    const rows = await this.post({
      type: 'candleSnapshot',
      req: { coin, interval: '15m', startTime: endTime - hours * 3600_000, endTime },
    });
    return rows.map((k) => ({ t: k.t, o: Number(k.o), c: Number(k.c) })).sort((a, b) => a.t - b.t);
  }
}
