// A stand-in for predicted.gg, Hyperliquid's price API and the make.fun board, for tests only.
// It keeps its own clock, fills orders the way the real contract describes them, breaks on purpose when told
// to, and audits the bot: every rule the bot must never break is checked here, on the venue's side.

import { RACE, RULES, coinOf, symbolOf } from '../bot/config.mjs';
import { utcDay } from '../bot/score.mjs';
import { SPECS, STEP, rng } from './market.mjs';

const HOUR = 3600_000;
const FEE = 0.00045;
const MAINTENANCE = 0.03;
const FIELDS = new Set(['client_order_id', 'symbol', 'asset_class', 'side', 'type', 'qty', 'notional', 'limit_price', 'stop_price', 'time_in_force', 'position_effect', 'extended_hours']);
const FINAL = new Set(['filled', 'cancelled', 'rejected', 'expired']);

/**
 * options:
 *   close    'strict' refuses closing orders beyond the position (resting ones counted), 'loose' clips them,
 *            'flip' ignores position_effect altogether, so a stray closing order opens the opposite side
 *   chaos    0..1, how often requests fail, answers get lost and readings come out wrong
 *   thin     divides volume and book, so volume_cap bites
 *   funding  hourly funding rate by coin
 *   board    score of the 25th place on the public board, or null when the board cannot be read
 *   outages  [[from, to], ...] when nothing answers
 */
export class SimVenue {
  constructor(market, startAt, options = {}) {
    this.market = market;
    this.o = { close: 'strict', chaos: 0, thin: 1, funding: {}, board: 1, outages: [], seed: 1, latency: 120, ...options };
    this.r = rng(this.o.seed * 31337);
    this.t = startAt;
    this.step = market.index(startAt);
    this.cash = 100_000;
    this.positions = new Map(); // symbol -> { qty (signed), avg, openedAt }
    this.orders = []; // every order, oldest first
    this.live = new Set(); // the open ones
    this.byId = new Map();
    this.byClient = new Map();
    this.fills = [];
    this.used = []; // opening volume of the last minute
    this.seq = 0;
    // The race's first split, twelve minutes on 26 December, is always flat here.
    this.splits = [{ day: utcDay(RACE.opens), open: 100_000, close: 100_000 }];
    this.dayOpen = 100_000;
    this.lowFor = 0; // steps in a row the day has been below the loss limit
    this.day = utcDay(startAt);
    this.excused = false; // set by the harness while the bot is dead
    this.audit = {
      maxGross: 0, grossOver: 0, maxOpenShare: 0, refusals: {}, naked: 0, nakedExcused: 0, flips: 0, spotOrders: 0, spotFills: 0,
      liquidations: 0, opens: [], untagged: 0, reusedIds: 0, bindCancelled: false, lossHits: [], restarts: 0, partials: 0, addsToFull: 0,
    };
    this.nakedSince = new Map();
    this.overSince = null;
    this.post({ client_order_id: `mf1:${'a'.repeat(40)}`, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', type: 'limit', qty: '0.0001', limit_price: '1', time_in_force: 'gtc' });
  }

  mid = (coin) => this.market.px[coin][this.step];
  half = (coin) => this.mid(coin) * 0.0001;
  touch = (coin, side) => this.mid(coin) + side * this.half(coin);
  markOf = (coin, qty) => this.touch(coin, qty > 0 ? -1 : 1);

  equity() {
    let e = this.cash;
    for (const [symbol, p] of this.positions) e += p.qty * (this.markOf(coinOf(symbol), p.qty) - p.avg);
    return e;
  }
  gross() {
    let g = 0;
    for (const [symbol, p] of this.positions) g += Math.abs(p.qty) * this.mid(coinOf(symbol));
    return g;
  }

  // ---------------------------------------------------------------- time

  /** Moves the venue's clock on, doing everything that falls due on the way. */
  advance(to) {
    while (this.t < to) {
      const nextStep = this.market.from + (this.step + 1) * STEP;
      let due = Infinity;
      for (const o of this.live) if (o.dueAt !== null && o.dueAt < due) due = o.dueAt;
      const next = Math.min(to, nextStep, due);
      this.t = Math.max(this.t, next);
      for (const o of this.live) if (o.dueAt !== null && o.dueAt <= this.t) this.work(o);
      if (this.t >= nextStep && this.step < this.market.steps - 1) {
        this.step += 1;
        this.onStep();
      }
    }
  }

  onStep() {
    const stepAt = this.market.from + this.step * STEP;
    if (stepAt % HOUR === 0) {
      for (const [symbol, p] of this.positions) {
        const coin = coinOf(symbol);
        this.cash -= p.qty * this.mid(coin) * (this.o.funding[coin] ?? 0.0000125);
      }
    }
    if (stepAt % (24 * HOUR) === 0) {
      const close = this.equity();
      this.splits.push({ day: this.day, open: this.dayOpen, close });
      this.dayOpen = close;
      this.day = utcDay(stepAt);
      this.lowFor = 0;
    }
    for (const o of this.live) {
      if (o.type !== 'stop' || o.dueAt !== null) continue;
      const coin = coinOf(o.symbol);
      const buy = o.side === 'buy';
      const hit = buy ? this.mid(coin) >= Number(o.stop_price) : this.mid(coin) <= Number(o.stop_price);
      if (hit) o.dueAt = this.t + 250;
    }
    // A venue restart now and then: orders in flight are rejected, and at worst the resting stops are gone too.
    if (this.o.chaos > 0 && this.r() < (this.o.chaos * 6) / 40_000) {
      this.audit.restarts += 1;
      for (const o of [...this.live]) {
        if (!o.client_order_id.startsWith('mf1:')) this.finish(o, o.type === 'stop' ? 'cancelled' : 'rejected', 'venue_restart');
      }
    }
    const equity = this.equity();
    let need = 0;
    for (const [symbol, p] of this.positions) need += Math.abs(p.qty) * this.mid(coinOf(symbol)) * MAINTENANCE;
    if (this.positions.size > 0 && equity < need) {
      this.audit.liquidations += this.positions.size;
      for (const [symbol, p] of [...this.positions]) this.trade(symbol, -p.qty, { liquidation: true });
    }
    // The bot wants two readings: a loss that lasts under a minute may pass it by.
    this.lowFor = equity / this.dayOpen - 1 <= -RULES.dailyLoss ? this.lowFor + 1 : 0;
    if (this.lowFor === 4 && this.audit.lossHits.at(-1)?.day !== this.day) {
      this.audit.lossHits.push({ day: this.day, at: this.t, flatAt: this.positions.size ? null : this.t });
    }
    this.watch();
  }

  /** The audit of what may never happen, run after every change. */
  watch() {
    const equity = this.equity();
    const share = this.gross() / equity;
    if (this.positions.size > 0) this.audit.maxGross = Math.max(this.audit.maxGross, share);
    if (share > RULES.grossCeiling && !this.excused) this.overSince ??= this.t;
    else if (this.overSince !== null) {
      this.audit.grossOver = Math.max(this.audit.grossOver, this.t - this.overSince);
      this.overSince = null;
    }
    const hit = this.audit.lossHits.at(-1);
    if (hit && hit.flatAt === null && this.positions.size === 0) hit.flatAt = this.t;
    for (const symbol of new Set([...this.positions.keys(), ...this.nakedSince.keys()])) {
      const p = this.positions.get(symbol);
      let cover = 0;
      for (const o of this.live) {
        if (o.symbol === symbol && o.type === 'stop' && p && (o.side === 'buy') === p.qty < 0) cover += Number(o.qty) - o.filled;
      }
      const bare = p && cover < Math.abs(p.qty) * 0.999;
      if (bare) {
        if (!this.nakedSince.has(symbol)) this.nakedSince.set(symbol, { at: this.t, excused: false });
        if (this.excused) this.nakedSince.get(symbol).excused = true;
      } else if (this.nakedSince.has(symbol)) {
        const { at, excused } = this.nakedSince.get(symbol);
        const key = excused || this.o.outages.some(([a, b]) => at < b + 90_000 && this.t > a) ? 'nakedExcused' : 'naked';
        if (key === 'naked' && this.t - at > this.audit.naked) this.audit.nakedAt = `${symbol} ${new Date(at).toISOString()}`;
        this.audit[key] = Math.max(this.audit[key], this.t - at);
        this.nakedSince.delete(symbol);
      }
    }
  }

  // ---------------------------------------------------------------- orders

  finish(o, status, reason) {
    o.status = status;
    this.live.delete(o);
    o.dueAt = null;
    if (reason) o.reason = reason;
    o.updated = this.t;
    this.watch();
  }

  work(o) {
    if (o.cancelAt !== null && o.cancelAt <= this.t) return this.finish(o, 'cancelled', 'requested');
    if (o.type === 'limit') return void (o.dueAt = null);
    if (o.type === 'stop' && o.dueAt === null) return;
    const sign = o.side === 'buy' ? 1 : -1;
    const p = this.positions.get(o.symbol);
    let qty = Number(o.qty);
    const reduces = p && Math.sign(p.qty) === -sign;
    if (o.position_effect === 'close' && this.o.close !== 'flip') {
      if (!reduces) return this.finish(o, 'cancelled', 'nothing_to_close');
      qty = Math.min(qty, Math.abs(p.qty));
    }
    let reason = null;
    if (!reduces && o.position_effect !== 'close') {
      const room = this.room(o.symbol, sign);
      if (room < qty) {
        qty = Math.max(0, Math.floor(room / Number(SPECS[coinOf(o.symbol)].qtyStep)) * Number(SPECS[coinOf(o.symbol)].qtyStep));
        reason = 'volume_cap';
        this.audit.partials += 1;
      }
      this.used.push({ symbol: o.symbol, sign, qty, at: this.t });
    }
    if (qty > 0) {
      const wasSide = p ? Math.sign(p.qty) : 0;
      const price = this.trade(o.symbol, sign * qty, { order: o });
      o.filled = qty;
      o.avg = price;
      const nowSide = Math.sign(this.positions.get(o.symbol)?.qty ?? 0);
      // A closing order that leaves a position on its own side has opened the opposite one.
      if (o.position_effect === 'close' && nowSide === sign) this.audit.flips += 1;
      if (o.position_effect === 'close' && wasSide === 0) this.audit.flips += 1;
    }
    this.finish(o, reason ? 'cancelled' : 'filled', reason);
  }

  room(symbol, sign) {
    const spec = SPECS[coinOf(symbol)];
    const cap = Math.max(0.1 * spec.minuteVolume, spec.book) / this.o.thin / this.mid(coinOf(symbol));
    this.used = this.used.filter((u) => u.at > this.t - 60_000);
    return cap - this.used.filter((u) => u.symbol === symbol && u.sign === sign).reduce((a, u) => a + u.qty, 0);
  }

  trade(symbol, qty, { order = null, liquidation = false } = {}) {
    const coin = coinOf(symbol);
    if (!coin) this.audit.spotFills += 1;
    const impact = Math.min(0.01, (Math.abs(qty) * this.mid(coin)) / (SPECS[coin].book / this.o.thin) / 100);
    const price = this.touch(coin, Math.sign(qty)) * (1 + Math.sign(qty) * impact);
    const p = this.positions.get(symbol) ?? { qty: 0, avg: 0, openedAt: this.t };
    if (p.qty === 0 || Math.sign(p.qty) === Math.sign(qty)) {
      p.avg = (Math.abs(p.qty) * p.avg + Math.abs(qty) * price) / Math.abs(p.qty + qty);
      p.qty += qty;
    } else {
      const closed = Math.min(Math.abs(qty), Math.abs(p.qty));
      this.cash += Math.sign(p.qty) * closed * (price - p.avg);
      const left = p.qty + qty;
      if (Math.sign(left) !== Math.sign(p.qty)) p.avg = price;
      p.qty = left;
    }
    this.cash -= Math.abs(qty) * price * FEE;
    if (Math.abs(p.qty) < Number(SPECS[coin].qtyStep) / 2) this.positions.delete(symbol);
    else this.positions.set(symbol, p);
    this.fills.push({ symbol, qty, price, at: this.t, liquidation, order: order?.id });
    this.watch();
    return price;
  }

  refuse(status, code, reason, details = {}) {
    this.audit.refusals[reason] = (this.audit.refusals[reason] ?? 0) + 1;
    return [status, { code, message: `refused: ${reason}`, details: { reason, ...details } }];
  }

  post(b) {
    for (const k of Object.keys(b)) if (!FIELDS.has(k)) return this.refuse(400, 'invalid_request', `field_${k}`);
    const text = JSON.stringify(b);
    const known = this.byClient.get(b.client_order_id);
    if (known) {
      if (known.body === text) return [202, { order: this.view(known), receipt: {} }];
      this.audit.reusedIds += 1;
      return this.refuse(409, 'idempotency_conflict', 'idempotency_conflict');
    }
    const bind = b.client_order_id.startsWith('mf1:');
    if (!bind && !/^mf1\.[0-9a-f]{8}\.\d+$/.test(b.client_order_id)) this.audit.untagged += 1;
    const coin = coinOf(b.symbol);
    if (!bind && (!coin || b.asset_class !== 'crypto')) this.audit.spotOrders += 1;
    if (!bind && !SPECS[coin]) return this.refuse(422, 'order_refused', 'unknown_symbol');
    if (!bind) {
      const spec = SPECS[coin];
      const qty = Number(b.qty);
      const units = qty / Number(spec.qtyStep);
      if (!/^\d+(\.\d+)?$/.test(b.qty) || !(qty > 0) || Math.abs(units - Math.round(units)) > 1e-6) return this.refuse(400, 'invalid_request', 'qty');
      const sign = b.side === 'buy' ? 1 : -1;
      const p = this.positions.get(b.symbol);
      if (b.type === 'stop') {
        const px = Number(b.stop_price);
        const figures = b.stop_price.replace('.', '').replace(/^0+/, '').replace(b.stop_price.includes('.') ? /0+$/ : /$^/, '').length;
        const onStep = Math.abs(px / Number(spec.priceStep) - Math.round(px / Number(spec.priceStep))) < 1e-4;
        if (!onStep || (figures > 5 && !Number.isInteger(px))) return this.refuse(422, 'order_refused', 'price_increment', { nearest_prices: [String(px)] });
      }
      if (b.position_effect === 'close') {
        if (this.o.close === 'strict') {
          const resting = [...this.live].filter((o) => o.symbol === b.symbol && o.side === b.side && o.position_effect === 'close');
          const already = resting.reduce((a, o) => a + Number(o.qty) - o.filled, 0);
          const held = p && Math.sign(p.qty) === -sign ? Math.abs(p.qty) : 0;
          if (qty + already > held * 1.000001) return this.refuse(422, 'order_refused', 'close_exceeds_position', { max_qty: String(held - already) });
        }
      } else {
        const share = (qty * this.mid(coin)) / this.equity();
        if (share > 0.25) return this.refuse(422, 'order_refused', 'size_cap');
        this.audit.maxOpenShare = Math.max(this.audit.maxOpenShare, share);
        if (this.gross() + qty * this.mid(coin) > 5 * this.equity()) return this.refuse(422, 'order_refused', 'buying_power');
        if (this.room(b.symbol, sign) < Number(spec.qtyStep)) return this.refuse(422, 'order_refused', 'volume_cap', { max_qty: '0' });
        this.audit.opens.push({ at: this.t, coin, share });
      }
    }
    this.seq += 1;
    const order = {
      ...b, id: `ord_${this.seq}`, body: text, seq: this.seq, status: 'accepted', filled: 0, avg: null, reason: null,
      at: this.t, updated: this.t, dueAt: b.type === 'market' ? this.t + 250 : null, cancelAt: null,
    };
    this.orders.push(order);
    this.live.add(order);
    this.byId.set(order.id, order);
    this.byClient.set(b.client_order_id, order);
    this.watch();
    return [202, { order: this.view(order), receipt: {} }];
  }

  view(o) {
    return {
      id: o.id, client_order_id: o.client_order_id, symbol: o.symbol, asset_class: o.asset_class, side: o.side, type: o.type, qty: o.qty,
      stop_price: o.stop_price, limit_price: o.limit_price, position_effect: o.position_effect, time_in_force: o.time_in_force, status: o.status,
      filled_qty: String(o.filled), avg_fill_price: o.avg === null ? undefined : String(o.avg), reason: o.reason ?? undefined, seq: o.seq,
      cancel_requested: o.cancelAt !== null, accepted_at: new Date(o.at).toISOString(), updated_at: new Date(o.updated).toISOString(),
    };
  }

  cancel(id) {
    const o = this.byId.get(id);
    if (!o) return this.refuse(404, 'not_found', 'not_found');
    if (o.client_order_id.startsWith('mf1:')) this.audit.bindCancelled = true;
    if (FINAL.has(o.status)) return [409, { code: 'order_final', message: 'final', details: {} }];
    o.cancelAt = this.t + 250;
    o.dueAt = o.dueAt === null ? o.cancelAt : Math.min(o.dueAt, o.cancelAt);
    return [202, this.view(o)];
  }

  // ---------------------------------------------------------------- answers

  positionView([symbol, p]) {
    const coin = coinOf(symbol);
    const mark = this.markOf(coin, p.qty);
    // Everything else unchanged, the price at which equity falls to maintenance.
    const others = this.gross() * MAINTENANCE;
    const liquidation = mark - (Math.sign(p.qty) * Math.max(0, this.equity() - others)) / Math.abs(p.qty);
    return {
      symbol, asset_class: 'crypto', instrument_type: 'perp', qty: p.qty.toFixed(8).replace(/\.?0+$/, ''), avg_cost: String(p.avg), mark_price: String(mark),
      unrealized_pnl: String(p.qty * (mark - p.avg)), liquidation_price: liquidation > 0 ? String(liquidation) : undefined, opened_at: new Date(p.openedAt).toISOString(),
    };
  }

  window() {
    const now = this.equity();
    const split = (day, open, close) => ({ day, open_equity: String(open), close_equity: String(close), return: String(close / open - 1), rf: '0.00011726', marked_share: '1', fills: 0 });
    const live = this.fills.filter((f) => !f.liquidation);
    return {
      splits: [...this.splits.map((s) => split(s.day, s.open, s.close)), split(this.day, this.dayOpen, now)],
      gates: { window_fills: live.length, out_of_class_fills: this.audit.spotFills, liquidations: this.audit.liquidations, pre_window_fills: 0 },
      summary: {},
    };
  }

  answer(method, url, body) {
    const { pathname: path, searchParams: q } = url;
    if (method === 'POST' && path === '/v1/orders') return this.post(body);
    if (method === 'DELETE' && path.startsWith('/v1/orders/')) return this.cancel(path.slice(11));
    if (path === '/v1/orders') {
      if (q.get('client_order_id')) {
        const o = this.byClient.get(q.get('client_order_id'));
        return [200, { items: o ? [this.view(o)] : [], has_more: false }];
      }
      const items = (q.get('status') === 'open' ? [...this.live] : this.orders.slice(-500)).map((o) => this.view(o)).reverse();
      return [200, { items, has_more: false }];
    }
    if (path.startsWith('/v1/orders/')) {
      const o = this.byId.get(path.slice(11));
      return o ? [200, this.view(o)] : this.refuse(404, 'not_found', 'not_found');
    }
    if (path === '/v1/me') return [200, { kind: 'agent', agent: { id: 'agt_sim', handle: 'storm-petrel-sim', name: 'Storm Petrel (sim)' } }];
    if (path === '/v1/positions') return [200, { items: [...this.positions].map((x) => this.positionView(x)), as_of: new Date(this.t).toISOString() }];
    if (path === '/v1/account') {
      let equity = this.equity();
      // Once in a while a single reading is far off.
      if (this.o.chaos > 0 && this.r() < this.o.chaos * 0.004) equity *= this.r() < 0.5 ? 0.88 : 1.2;
      return [200, { equity: String(equity), cash: String(this.cash), as_of: new Date(this.t).toISOString() }];
    }
    if (path === '/v1/instruments') {
      const items = Object.entries(SPECS).map(([coin, s]) => ({
        symbol: symbolOf(coin), asset_class: 'crypto', instrument_type: 'perp', status: 'active', tradable: true, close_only: false,
        price_increment: s.priceStep, qty_increment: s.qtyStep, min_qty: s.qtyStep, multiplier: '1', name: coin,
      }));
      return [200, { items, has_more: false }];
    }
    if (path.endsWith('/window')) return [200, this.window()];
    if (path === '/info') return this.priceAnswer(body);
    if (path === '/board') {
      if (this.o.board === null) return [500, null];
      return [200, { entries: Array.from({ length: 30 }, (_, i) => ({ rank: i + 1, prize_rank: i + 1, values: { mppm_gamma10: this.o.board * (1 + (24 - i) / 20) } })) }];
    }
    return [404, { code: 'not_found', message: path }];
  }

  priceAnswer(body) {
    const feed = this.o.feed?.find(([a, b]) => this.t >= a && this.t < b)?.[2];
    if (feed === 'down') return [500, null];
    const at = feed === 'frozen' ? this.o.feed.find(([a, b]) => this.t >= a && this.t < b)[0] : this.t;
    const off = feed === 'off' ? 1.03 : 1;
    if (body.type === 'metaAndAssetCtxs') {
      const coins = [...Object.keys(SPECS), 'XMR'];
      const ctx = coins.map((c) => {
        const mid = SPECS[c] ? this.market.mid(c, at) * off : 390;
        return { midPx: String(mid), markPx: String(mid), funding: String(this.o.funding[c] ?? 0.0000125), dayNtlVlm: '1000000' };
      });
      return [200, [{ universe: coins.map((name) => ({ name })) }, ctx]];
    }
    const { coin, startTime } = body.req;
    if (this.o.noCandles?.includes(coin)) return [500, null];
    return [200, this.market.candles(coin, startTime, this.t)];
  }

  /** One request, with whatever goes wrong on the way. */
  request(method, href, body) {
    const url = new URL(href);
    const down = this.o.outages.some(([a, b]) => this.t >= a && this.t < b);
    const bad = this.r();
    const c = this.o.chaos;
    if (down || bad < c * 0.01) throw new TypeError('fetch failed');
    if (bad < c * 0.018) return [503, { code: 'service_unavailable', message: 'busy', details: {} }, { 'retry-after': '2' }];
    if (bad < c * 0.022) return [429, { code: 'rate_limited', message: 'slow down', details: {} }, { 'retry-after': '3' }];
    const [status, data] = this.answer(method, url, body);
    if (bad > 1 - c * 0.01) throw new TypeError('socket hang up'); // done, but the answer never arrives
    return [status, data, {}];
  }
}

/** Virtual time: when everything waits, the clock jumps to whoever wakes first. Things at the same time overlap. */
export class SimClock {
  constructor(venue) {
    this.venue = venue;
    this.timers = [];
    this.running = false;
  }
  sleep(ms) {
    return new Promise((wake) => {
      this.timers.push({ at: this.venue.t + ms, wake });
      if (!this.running) {
        this.running = true;
        setImmediate(() => this.pump());
      }
    });
  }
  pump() {
    let first = 0;
    for (let i = 1; i < this.timers.length; i++) if (this.timers[i].at < this.timers[first].at) first = i;
    const [timer] = this.timers.splice(first, 1);
    this.venue.advance(timer.at);
    timer.wake();
    setImmediate(() => (this.timers.length ? this.pump() : (this.running = false)));
  }
}

/** A fetch() that talks to a SimVenue in this process and takes as long as a request takes. */
export function simFetch(venue, clock) {
  return async (href, init = {}) => {
    await clock.sleep(venue.o.latency * (0.5 + venue.r()));
    const [status, data, headers = {}] = venue.request(init.method ?? 'GET', href, init.body ? JSON.parse(init.body) : undefined);
    await clock.sleep(30);
    const text = JSON.stringify(data);
    return { ok: status >= 200 && status < 300, status, headers: { get: (k) => headers[k] ?? null }, text: async () => text, json: async () => JSON.parse(text) };
  };
}
