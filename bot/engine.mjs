// Storm Petrel's engine: one `tick()` reads the venue, makes it safe, then trades.
//
// The venue is the truth. Positions and open orders are read afresh every tick; the state file only holds
// what the venue cannot tell (the order counter, each day's opening equity, trailing levels, plans under way).
//
// The API does not promise that position_effect "close" can only reduce, so nothing here relies on it:
// closing orders carry the exact quantity just read, a stop is cancelled before its replacement is sent,
// and stops without a position are cancelled at once.

import { COINS, LOOP, RACE, RULES, coinOf, symbolOf } from './config.mjs';
import { isFinal } from './clients.mjs';
import { projectedScore, raceDays, scoreIfFlat, splitsBegun, utcDay } from './score.mjs';
import { choose, floorTo, lastSlot, nextSlot, priceText, rankCoins, stopDistance, trailingStop, trendOf, weightOf } from './signal.mjs';

const TAG = /^mf1\.[0-9a-f]{8}\.(\d+)$/;
const isBind = (o) => String(o.client_order_id).startsWith('mf1:');
const isOurs = (o) => TAG.test(String(o.client_order_id));
const sideWord = (side) => (side > 0 ? 'buy' : 'sell');
const pct = (x, digits = 2) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(digits)}%`;
const short = (x) => (x === undefined || x === null ? '-' : String(Number(Number(x).toPrecision(6))));
export const wib = (ms) => new Date(ms + 7 * 3600_000).toISOString().slice(5, 16).replace('T', ' ');

const freshState = () => ({
  n: 0,
  lastDecision: 0,
  days: {}, // UTC day -> { open, from }
  splits: {}, // finished UTC day -> { r, rf }
  coins: {}, // coin -> { side, dist, best, stop }
  openings: {}, // coin -> an opening under way
  closing: {}, // coin -> why it is being closed
  restDay: null, // the UTC day the daily loss limit was hit
  banked: null, // set once, when the score is locked in
  board: null, // { score, at } of the last paid place
  pending: null, // an order sent whose answer is not known yet
});

export class Engine {
  constructor({ venue, prices, readBoard, store, now, sleep, log, commit8, haltedAt = () => null }) {
    Object.assign(this, { venue, prices, readBoard, store, now, sleep, log, commit8, haltedAt });
    const saved = store.load();
    this.isNew = !saved;
    this.state = { ...freshState(), ...(saved ?? {}) };
    this.instruments = new Map();
    this.handle = null;
    this.fills = null;
    this.done = false;
    this.nakedAt = {}; // coin -> since when its stop has been missing
    this.throughAt = {}; // coin -> since when the price has been beyond its stop
    this.windowAt = 0;
    this.boardDueAt = 0;
    this.lastTickAt = 0;
    this.statusAt = 0;
    this.retryDecisionAt = 0;
    this.decisionDueAt = 0;
    this.missingSince = null; // since when a coin's history has been unreadable at a decision
    this.warned = {};
  }

  save = () => this.store.save(this.state);

  /** Logs a repeating complaint at most once every five minutes. */
  warn(key, text) {
    if (this.now() - (this.warned[key] ?? -Infinity) < 300_000) return;
    this.warned[key] = this.now();
    this.log(text);
  }

  get busy() {
    return Object.keys(this.state.openings).length + Object.keys(this.state.closing).length > 0;
  }

  // ---------------------------------------------------------------- start

  async start() {
    const me = await this.venue.get('/v1/me');
    this.handle = me.agent.handle;
    this.log(`agent @${this.handle} (${me.agent.name})`);
    await this.loadInstruments();

    // The order counter never goes back, even when the state file was lost.
    const recent = (await this.venue.get('/v1/orders?limit=500')).items.filter(isOurs);
    for (const o of recent) this.state.n = Math.max(this.state.n, Number(TAG.exec(o.client_order_id)[1]));
    if (this.isNew && recent.length > 0) {
      this.state.lastDecision = Math.max(...recent.map((o) => Date.parse(o.accepted_at)));
      this.log('state file missing: carrying on from the positions and orders on the venue');
    }
    this.save();

    try {
      await this.prices.refresh();
      this.log(`HARGA OK (${this.prices.coins.size} koin, BTC ${this.prices.mid('BTC')})`);
    } catch (err) {
      this.log(`HARGA GAGAL: ${err.message}`);
    }
    await this.refreshWindow();
  }

  async loadInstruments() {
    const page = await this.venue.get('/v1/instruments?asset_class=crypto&instrument_type=perp&limit=500');
    const next = new Map();
    for (const i of page.items) {
      const coin = coinOf(i.symbol);
      if (coin && COINS.includes(coin)) {
        next.set(coin, {
          tradable: i.tradable === true && i.status === 'active' && !i.close_only,
          priceStep: i.price_increment,
          qtyStep: i.qty_increment,
          minQty: Number(i.min_qty),
        });
      }
    }
    if (next.size > 0) this.instruments = next;
    const missing = COINS.filter((c) => !next.get(c)?.tradable);
    this.warn('coins', `koin dipakai: ${[...next.keys()].join(' ')}${missing.length ? ` | tidak ada di venue: ${missing.join(' ')}` : ''}`);
  }

  // ---------------------------------------------------------------- orders

  /** Sends one tagged order. Its number is written down before it leaves, so no number is ever used twice. */
  async place(body) {
    if (this.state.pending) await this.resolvePending();
    this.state.n += 1;
    const id = `mf1.${this.commit8}.${this.state.n}`;
    this.state.pending = id;
    this.save();
    const answer = await this.venue.submit({ client_order_id: id, ...body });
    if (answer.reason !== 'unknown') {
      this.state.pending = null;
      this.save();
    }
    if (!answer.ok) this.log(`order ${id} ditolak: ${answer.message}`);
    if (answer.reason === 'idempotency_conflict') this.state.n += 1000;
    return answer;
  }

  /** An order whose answer was lost: looks it up before anything else is sent. */
  async resolvePending() {
    const order = await this.venue.findByClientId(this.state.pending);
    if (order && order.type === 'market' && !isFinal(order)) await this.venue.settle(order.id);
    this.log(`order ${this.state.pending}: ${order ? order.status : 'tidak pernah sampai'}`);
    this.state.pending = null;
    this.save();
  }

  stopsOf(symbol, orders) {
    return orders.filter((o) => o.symbol === symbol && isOurs(o) && o.type === 'stop' && !isFinal(o));
  }

  async cancelStops(symbol) {
    const stops = this.stopsOf(symbol, await this.venue.openOrders());
    const gone = await Promise.all(stops.map((o) => this.venue.cancel(o.id)));
    return gone.every(Boolean);
  }

  async readPosition(coin) {
    return (await this.venue.positions()).find((p) => p.coin === coin) ?? null;
  }

  /**
   * One market order that takes `share` of a position off, or all of it. The coin's stops go first and the
   * position is read again after that: a stop firing beside this order could otherwise sell the same coins twice.
   * Returns the order, or null when nothing was sent or the venue did not take it.
   */
  async sendReduce(coin, share = 1) {
    if (!(await this.cancelStops(symbolOf(coin)))) return null;
    const p = await this.readPosition(coin);
    if (!p) return null;
    const inst = this.instruments.get(coin);
    const part = share < 1 && inst ? floorTo(p.qty * share, inst.qtyStep) : p.qtyText;
    const answer = await this.place({
      symbol: p.symbol,
      asset_class: 'crypto',
      side: sideWord(-p.side),
      type: 'market',
      qty: Number(part) > 0 ? part : p.qtyText,
      time_in_force: 'gtc',
      position_effect: 'close',
    });
    if (!answer.ok) return null;
    const order = await this.venue.settle(answer.order.id);
    if (order && !isFinal(order)) await this.venue.cancel(order.id);
    if (Number(order?.filled_qty) > 0) this.fills = (this.fills ?? 0) + 1;
    return order;
  }

  /** Closes a coin completely and clears its stops. True once the venue shows it flat. */
  async closePosition(coin, why) {
    this.state.closing[coin] = why;
    delete this.state.openings[coin];
    this.save();
    // An entry needs 10 fills to count. A book closed for good before that is closed in more, smaller orders.
    const forGood = this.state.banked || this.now() >= RACE.flattenAt;
    const missing = forGood ? RULES.minFills + 1 - (this.fills ?? 0) : 0;
    let parts = Math.min(8, Math.max(1, Math.ceil(missing / Math.max(1, this.positions?.length ?? 1))));
    for (let i = parts + 3; i > 0; i--) {
      const p = await this.readPosition(coin);
      if (!p) {
        await this.cancelStops(symbolOf(coin));
        delete this.state.closing[coin];
        delete this.state.coins[coin];
        delete this.nakedAt[coin];
        delete this.throughAt[coin];
        this.save();
        return true;
      }
      const order = await this.sendReduce(coin, 1 / parts);
      if (order) parts = Math.max(1, parts - 1);
      if (order) this.log(`TUTUP ${coin} ${p.side > 0 ? 'long' : 'short'} ${short(order.filled_qty)} @ ${short(order.avg_fill_price)} (${why})`);
      if (parts === 1 && !order) await this.sleep(1000);
    }
    if (!(await this.readPosition(coin))) return this.closePosition(coin, why);
    this.warn(`close-${coin}`, `${coin} belum tertutup, dicoba lagi di putaran berikutnya`);
    return false;
  }

  /** Flat everywhere. With `everything`, every open order but the bind order goes too. */
  async closeAll(why, everything = false) {
    this.state.openings = {};
    this.save();
    let flat = true;
    for (const p of await this.venue.positions()) {
      if (!p.coin) this.warn(`odd-${p.symbol}`, `PERINGATAN: posisi asing ${p.symbol}, bot tidak menyentuhnya`);
      else if (!(await this.closePosition(p.coin, why))) flat = false;
    }
    for (const o of await this.venue.openOrders()) {
      if (!isBind(o) && (everything || isOurs(o)) && !(await this.venue.cancel(o.id))) flat = false;
    }
    if (flat) {
      this.state.closing = {};
      this.state.coins = {};
      this.save();
    }
    return flat;
  }

  // ---------------------------------------------------------------- one round

  async tick() {
    const t = this.now();
    if (this.state.pending) await this.resolvePending();
    await this.refreshPrices();

    // Orders first, then positions: a stop that fires in between can then never look like a missing stop.
    this.orders = await this.venue.openOrders();
    this.positions = await this.venue.positions();
    this.account = await this.venue.account();
    await this.rollDay(t);
    this.lastTickAt = t;

    if (t >= RACE.flattenAt) {
      if (await this.closeAll('lomba selesai', true)) {
        this.done = true;
        this.log('Lomba selesai: semua posisi tertutup, semua order kecuali order bind dibatalkan.');
      }
      return;
    }

    const halted = this.haltedAt();
    if (halted !== null) {
      this.warn('halt', 'BERHENTI: perintah darurat aktif, bot tidak membuka posisi (lihat bot/flatten.mjs)');
      this.state.openings = {};
      // The emergency command is closing things itself; step in only when it seems to have died.
      if (t - halted > 120_000 && this.positions.length > 0) await this.closeAll('perintah darurat');
      this.status(t);
      return;
    }

    await this.checkDailyLoss(t);
    await this.checkBank(t);
    if (this.state.banked || this.state.restDay === utcDay(t)) {
      const busy = this.positions.length > 0 || this.orders.some(isOurs) || this.busy;
      if (busy) await this.closeAll(this.state.banked ? 'skor dikunci' : 'batas rugi harian');
      this.status(t);
      return;
    }

    const closed = await this.workClosings();
    const trimmed = await this.trimRisk();
    if (closed || trimmed) {
      this.orders = await this.venue.openOrders();
      this.positions = await this.venue.positions();
    }
    await this.guardStops();
    await this.maybeDecide(t);
    await this.workOpenings();
    this.status(t);
  }

  async refreshPrices() {
    if (this.now() - this.prices.at < LOOP.priceEveryMs) return;
    try {
      await this.prices.refresh();
    } catch (err) {
      this.warn('prices', `HARGA GAGAL: ${err.message}`);
    }
  }

  /** Why no position may be opened right now, or null. */
  pricesUnfit() {
    if (this.prices.ageMs() > RULES.maxPriceAgeMs) return 'harga terlalu tua';
    for (const p of this.positions) {
      const mid = p.coin && this.prices.mid(p.coin);
      if (mid && p.mark && Math.abs(mid / p.mark - 1) > RULES.maxPriceGap) return `harga ${p.coin} beda ${pct(mid / p.mark - 1)} dari venue`;
    }
    return null;
  }

  markOf = (p) => p.mark ?? this.prices.mid(p.coin) ?? p.avg;
  gross = () => this.positions.reduce((a, p) => a + p.qty * this.markOf(p), 0);

  // ---------------------------------------------------------------- the day, the score

  async rollDay(t) {
    const today = utcDay(t);
    if (!this.state.days[today]) {
      // Seen live, the first equity of the day is its opening. After a gap the venue's own record says it.
      if (t - this.lastTickAt < 300_000) {
        const before = utcDay(t - 86_400_000);
        const open = this.state.days[before]?.open;
        if (open) this.state.splits[before] ??= { r: this.account.equity / open - 1 };
        this.state.days[today] = { open: this.account.equity, from: 'bot' };
      }
      this.windowAt = 0;
    }
    if (t - this.windowAt >= LOOP.windowEveryMs) await this.refreshWindow();
    this.state.days[today] ??= { open: this.account.equity, from: 'late' };
    this.save();
  }

  async refreshWindow() {
    this.windowAt = this.now();
    const span = `from=${new Date(RACE.opens).toISOString()}&to=${new Date(RACE.closes).toISOString()}`;
    try {
      const w = await this.venue.get(`/v1/agents/${encodeURIComponent(this.handle)}/window?${span}&class=crypto&instrument_type=perp`, 2);
      const today = utcDay(this.now());
      for (const s of w.splits) {
        const open = Number(s.open_equity);
        if (s.day < today) this.state.splits[s.day] = { r: Number(s.return), rf: Number(s.rf) };
        else if (s.day === today && open > 0) this.state.days[today] = { open, from: 'venue' };
      }
      this.fills = w.gates.window_fills;
      if (w.gates.liquidations > 0) this.warn('liq', 'PERINGATAN: venue mencatat likuidasi');
      if (w.gates.out_of_class_fills > 0) this.warn('class', 'PERINGATAN: ada transaksi di luar perps');
    } catch (err) {
      this.warn('window', `catatan lomba belum terbaca: ${err.message}`);
    }
  }

  dayReturn = (equity, t = this.now()) => equity / this.state.days[utcDay(t)].open - 1;
  score = (equity, t = this.now()) => projectedScore(this.state.splits, utcDay(t), this.dayReturn(equity, t));

  /** True when `test` holds for the equity just read and for a second reading a few seconds later. */
  async twice(test) {
    if (this.account.atCost || !test(this.account.equity)) return false;
    await this.sleep(4000);
    const again = await this.venue.account();
    if (again.atCost || !test(again.equity)) {
      this.log('pembacaan ekuitas janggal sesaat, diabaikan');
      this.account = again;
      return false;
    }
    this.account = again;
    return true;
  }

  async checkDailyLoss(t) {
    const today = utcDay(t);
    if (this.state.banked || this.state.restDay === today) return;
    if (await this.twice((equity) => this.dayReturn(equity, t) <= -RULES.dailyLoss)) {
      this.state.restDay = today;
      this.state.openings = {};
      this.save();
      this.log(`BATAS RUGI HARIAN: ${pct(this.dayReturn(this.account.equity, t))} hari ini. Tutup semua, lanjut besok 07:00 WIB.`);
    }
  }

  /** The score that should still be paid at the end. Infinity, so never banked, without a recent board. */
  bankLevel(t) {
    const { board } = this.state;
    if (!board || !(t - board.at <= RULES.bankBoardMaxAgeMs)) return Infinity;
    return Math.max(RULES.bankFloor, board.score, RULES.bankBoardFactor * scoreIfFlat(board.score, splitsBegun(t)));
  }

  bankText(t) {
    const level = this.bankLevel(t);
    return Number.isFinite(level) ? level.toFixed(2) : 'menunggu papan';
  }

  async checkBank(t) {
    if (this.state.banked) return;
    if (t >= this.boardDueAt) {
      this.boardDueAt = t + LOOP.boardRetryMs;
      try {
        const score = await this.readBoard();
        if (!Number.isFinite(score)) throw new Error('skor bukan angka');
        this.state.board = { score, at: t };
        this.boardDueAt = t + LOOP.boardEveryMs;
        this.log(`papan: skor peringkat ${RULES.bankBoardPlace} = ${score}, batas kunci ${this.bankText(t)}`);
      } catch (err) {
        this.warn('board', `papan peringkat tidak terbaca: ${err.message}`);
      }
    }
    // Banking is final, so it waits until every finished day is on record.
    if (raceDays().some(({ day }) => day < utcDay(t) && !this.state.splits[day])) return;
    const level = this.bankLevel(t);
    if (await this.twice((equity) => this.score(equity, t) >= level)) {
      this.state.banked = { at: t, score: this.score(this.account.equity, t) };
      this.state.openings = {};
      this.save();
      this.log(`SKOR DIKUNCI di ${this.state.banked.score.toFixed(2)} (batas ${level.toFixed(2)}). Tidak ada posisi baru sampai lomba selesai.`);
    }
  }

  // ---------------------------------------------------------------- safety

  async workClosings() {
    for (const p of this.positions) {
      const known = p.coin && this.state.coins[p.coin];
      if (known && known.side !== p.side) this.state.closing[p.coin] = 'arah tidak sesuai rencana';
    }
    const coins = Object.keys(this.state.closing);
    for (const coin of coins) await this.closePosition(coin, this.state.closing[coin]);
    if (coins.length) this.positions = await this.venue.positions();
    return coins.length > 0;
  }

  /** Cuts the book when it outgrows its ceiling, and any position whose liquidation price is too near. True if it did. */
  async trimRisk() {
    for (let i = 0; ; i++) {
      const { equity } = this.account;
      let target = null;
      let share = 0;
      if (this.gross() > RULES.grossTrimAt * equity) {
        target = [...this.positions].sort((a, b) => b.qty * this.markOf(b) - a.qty * this.markOf(a))[0];
        share = (this.gross() - RULES.grossOpenLimit * equity) / (target.qty * this.markOf(target));
      } else {
        target = this.positions.find((p) => {
          const stop = p.coin && this.state.coins[p.coin]?.stop;
          if (!stop || !p.liquidation) return false;
          const mark = this.markOf(p);
          return p.side * (mark - p.liquidation) < RULES.liquidationBuffer * p.side * (mark - stop);
        });
        share = 0.3;
      }
      if (!target?.coin || i === 4) return i > 0;
      this.log(`KECILKAN ${target.coin} sebanyak ${(share * 100).toFixed(0)}%: total posisi ${(this.gross() / equity).toFixed(2)}x ekuitas`);
      await this.sendReduce(target.coin, share);
      await this.protect(target.coin);
      this.positions = await this.venue.positions();
      this.account = await this.venue.account();
    }
  }

  async adopt(p) {
    let dist = 0.05;
    try {
      const trend = trendOf(await this.prices.candles(p.coin), this.prices.mid(p.coin) ?? this.markOf(p), this.now());
      if (trend) dist = stopDistance(trend.dailyVol);
    } catch (err) {
      this.warn(`adopt-${p.coin}`, `riwayat ${p.coin} tidak terbaca (${err.message}), stop dipasang 5%`);
    }
    const levels = this.stopsOf(p.symbol, this.orders).map((o) => Number(o.stop_price));
    const stop = levels.length ? (p.side > 0 ? Math.max(...levels) : Math.min(...levels)) : null;
    this.state.coins[p.coin] = { side: p.side, dist, best: p.avg, stop };
    this.log(`mengambil alih posisi ${p.coin} dari venue`);
    this.save();
  }

  /** Every position gets its stop, and every stop has a position. */
  async guardStops() {
    for (const p of this.positions) {
      if (!p.coin) {
        this.warn(`odd-${p.symbol}`, `PERINGATAN: posisi asing ${p.symbol}, bot tidak menyentuhnya`);
        continue;
      }
      try {
        if (!this.state.coins[p.coin]) await this.adopt(p);
        await this.ensureStop(p, this.orders);
      } catch (err) {
        this.warn(`stop-${p.coin}`, `stop ${p.coin}: ${err.message}`);
      }
    }
    const held = new Set(this.positions.map((p) => p.symbol));
    for (const o of this.orders) {
      if (isOurs(o) && !held.has(o.symbol)) await this.venue.cancel(o.id);
    }
    for (const coin of Object.keys(this.state.coins)) {
      if (!held.has(symbolOf(coin)) && !this.state.openings[coin]) {
        if (this.state.coins[coin].stop !== null) this.log(`${coin} sudah tertutup oleh stop di venue`);
        delete this.state.coins[coin];
        delete this.nakedAt[coin];
        this.save();
      }
    }
  }

  /** The same for one coin, on what the venue shows this moment. */
  async protect(coin) {
    const orders = await this.venue.openOrders();
    const p = await this.readPosition(coin);
    if (p) await this.ensureStop(p, orders);
  }

  async ensureStop(p, orders) {
    const { coin, side } = p;
    const track = this.state.coins[coin];
    const inst = this.instruments.get(coin);
    const mark = this.markOf(p);
    // A single odd print must not drag the stop: of the two price sources, the less favourable one counts.
    const mid = this.prices.ageMs() < RULES.maxPriceAgeMs ? (this.prices.mid(coin) ?? mark) : mark;
    const sure = side > 0 ? Math.min(mark, mid) : Math.max(mark, mid);
    track.best = side > 0 ? Math.max(track.best, p.avg, sure) : Math.min(track.best, p.avg, sure);
    const want = trailingStop(side, track.best, track.dist, track.stop);

    const stops = this.stopsOf(p.symbol, orders).filter((o) => o.side === sideWord(-side));
    const covered = stops.reduce((a, o) => a + Number(o.qty) - Number(o.filled_qty ?? 0), 0);
    const slack = inst.minQty / 2;
    const levels = stops.map((o) => Number(o.stop_price));
    const loosest = levels.length ? (side > 0 ? Math.min(...levels) : Math.max(...levels)) : null;
    const isCovered = covered >= p.qty - slack;
    if (side * (mark - (isCovered ? loosest : want)) <= 0) {
      // The venue's own stop should be filling now. If it has not a few seconds later, the bot closes.
      this.throughAt[coin] ??= this.now();
      if (!isCovered || this.now() - this.throughAt[coin] > 5000) await this.closePosition(coin, 'harga melewati stop');
      return;
    }
    delete this.throughAt[coin];

    if (isCovered) delete this.nakedAt[coin];
    else this.nakedAt[coin] ??= this.now();
    if (this.nakedAt[coin] !== undefined && this.now() - this.nakedAt[coin] > RULES.nakedLimitMs) {
      await this.closePosition(coin, 'stop tidak bisa dipasang');
      return;
    }

    const behind = loosest === null ? 0 : (side * (want - loosest)) / (track.best * track.dist);
    if (stops.length > 0 && (covered > p.qty + slack || behind >= RULES.trailStep)) {
      const gone = await Promise.all(stops.map((o) => this.venue.cancel(o.id)));
      if (!gone.every(Boolean)) return;
      const now = await this.readPosition(coin);
      if (now && now.side === side) await this.placeStop(now, now.qtyText, want);
    } else if (!isCovered) {
      await this.placeStop(p, stops.length === 0 ? p.qtyText : floorTo(p.qty - covered, inst.qtyStep), want);
    }
  }

  async placeStop(p, qty, level) {
    const track = this.state.coins[p.coin];
    const body = {
      symbol: p.symbol,
      asset_class: 'crypto',
      side: sideWord(-p.side),
      type: 'stop',
      qty,
      stop_price: priceText(level, this.instruments.get(p.coin).priceStep),
      time_in_force: 'gtc',
      position_effect: 'close',
    };
    let answer = await this.place(body);
    if (answer.reason === 'price_increment' && answer.details.nearest_prices?.length) {
      body.stop_price = String(answer.details.nearest_prices[0]);
      answer = await this.place(body);
    }
    if (!answer.ok || answer.order.status === 'rejected') return false;
    const placed = Number(body.stop_price);
    if (track.stop === null || p.side * (placed - track.stop) > 0) track.stop = placed;
    this.save();
    this.log(`STOP ${p.coin} ${short(qty)} di ${body.stop_price}`);
    return true;
  }

  // ---------------------------------------------------------------- decisions

  async maybeDecide(t) {
    let due = null;
    if (this.state.lastDecision === 0) due = this.decisionDueAt ||= t;
    else {
      const slot = lastSlot(t);
      if (slot > this.state.lastDecision && t - slot < RULES.lateDecisionMs) due = slot;
    }
    if (due === null || t < this.retryDecisionAt || this.now() >= RACE.flattenAt - RULES.openingMs) return;

    const unfit = this.pricesUnfit();
    if (unfit) {
      this.warn('decide', `keputusan ditunda: ${unfit}`);
      this.retryDecisionAt = t + 30_000;
      return;
    }
    await this.loadInstruments().catch((err) => this.warn('instruments', `daftar koin: ${err.message}`));

    const trends = {};
    const missing = [];
    for (const [coin, inst] of this.instruments) {
      if (!inst.tradable) continue;
      try {
        const trend = trendOf(await this.prices.candles(coin), this.prices.mid(coin), this.now());
        if (!trend) throw new Error('riwayat tidak lengkap');
        trends[coin] = { ...trend, fundingHourly: this.prices.funding(coin) };
      } catch (err) {
        missing.push(coin);
        this.warn(`candles-${coin}`, `${coin}: ${err.message}`);
      }
      await this.sleep(150);
    }
    // One coin without data does not stop the round, but it gets three minutes to come back first.
    const tooFew = Object.keys(trends).length < 3;
    if (missing.length > 0) this.missingSince ??= t;
    if (tooFew || (missing.length > 0 && t - this.missingSince < 180_000)) {
      this.retryDecisionAt = t + 30_000;
      return;
    }
    this.missingSince = null;
    this.applyDecision(t, trends, missing);
    await this.workClosings();
  }

  applyDecision(t, trends, missing) {
    const { state } = this;
    const { equity } = this.account;
    const ranked = rankCoins(trends);
    const held = {};
    for (const p of this.positions) if (p.coin) held[p.coin] = p.side;
    for (const [coin, op] of Object.entries(state.openings)) held[coin] ??= op.side;
    const plan = choose(ranked, held, missing);

    const keptWeight = this.positions.filter((p) => plan.keep.includes(p.coin)).reduce((a, p) => a + (p.qty * this.markOf(p)) / equity, 0);
    const wanted = plan.open.map((x) => weightOf(x.dailyVol));
    const room = Math.max(0, RULES.grossOpenLimit - keptWeight);
    const squeeze = Math.min(1, room / Math.max(1e-9, wanted.reduce((a, b) => a + b, 0)));

    for (const coin of plan.close) {
      delete state.openings[coin];
      state.closing[coin] = 'sinyal berubah';
    }
    const firstRound = (this.fills ?? 0) < RULES.minFills;
    plan.open.forEach((x, i) => {
      const weight = wanted[i] * squeeze;
      if (weight < 0.05) return;
      state.openings[x.coin] = {
        side: x.side,
        weight,
        targetQty: (weight * equity) / this.prices.mid(x.coin),
        slices: Math.max(RULES.minSlices, Math.ceil(weight / RULES.maxSliceWeight), firstRound ? Math.ceil(RULES.firstRoundOrders / plan.open.length) : 0),
        sent: 0,
        seen: 0,
        scale: 1,
        refused: 0,
        nextAt: t,
        deadline: t + RULES.openingMs,
      };
      state.coins[x.coin] = { side: x.side, dist: stopDistance(x.dailyVol), best: this.prices.mid(x.coin), stop: null };
    });
    state.lastDecision = t;
    this.save();

    this.log(`KEPUTUSAN ${wib(t)} WIB: ${ranked.map((x) => `${x.coin} ${(x.side * x.strength).toFixed(2)}`).join(', ')}`);
    this.log(
      `  tahan: ${plan.keep.join(' ') || '-'} | tutup: ${plan.close.join(' ') || '-'} | buka: ${
        plan.open.map((x) => `${x.side > 0 ? 'LONG' : 'SHORT'} ${x.coin} ${(state.openings[x.coin]?.weight ?? 0).toFixed(2)}x stop ${(stopDistance(x.dailyVol) * 100).toFixed(1)}%`).join(', ') || '-'
      }`,
    );
  }

  async workOpenings() {
    for (const coin of Object.keys(this.state.openings)) {
      const op = this.state.openings[coin];
      if (!op || this.now() < op.nextAt || this.state.closing[coin]) continue;
      try {
        await this.slice(coin, op);
      } catch (err) {
        op.nextAt = this.now() + 15_000;
        this.log(`membuka ${coin}: ${err.message}`);
      }
    }
  }

  endOpening(coin, why) {
    delete this.state.openings[coin];
    this.save();
    this.log(`pembukaan ${coin} selesai: ${why}`);
  }

  async slice(coin, op) {
    const t = this.now();
    this.positions = await this.venue.positions();
    const p = this.positions.find((x) => x.coin === coin) ?? null;
    if (p && p.side !== op.side) return void (await this.closePosition(coin, 'arah tidak sesuai rencana'));
    if (!p && op.seen > 0) return this.endOpening(coin, 'stop kena di tengah pembukaan');
    if (t > op.deadline) return this.endOpening(coin, 'waktu 15 menit habis');

    const inst = this.instruments.get(coin);
    const price = this.prices.mid(coin);
    const left = op.targetQty - (p?.qty ?? 0);
    if (left < Math.max(inst.minQty, 0.02 * op.targetQty)) return this.endOpening(coin, 'ukuran penuh');
    if (p && op.side * (this.markOf(p) / p.avg - 1) < -RULES.abandonOpeningAt * this.state.coins[coin].dist) {
      return this.endOpening(coin, 'harga berbalik, sisanya tidak dibuka');
    }
    const unfit = price ? this.pricesUnfit() : 'tidak ada harga';
    if (unfit) {
      this.warn('open', `pembukaan ${coin} ditunda: ${unfit}`);
      op.nextAt = t + 10_000;
      return;
    }

    const { equity } = this.account;
    const room = RULES.grossOpenLimit * equity - this.gross();
    const qty = floorTo(
      Math.min(left / Math.max(1, op.slices - op.sent), (RULES.maxSliceWeight * op.scale * equity) / price, room / price),
      inst.qtyStep,
    );
    op.nextAt = t + RULES.sliceGapMs;
    if (this.haltedAt() !== null) return; // the emergency command may have come in the middle of a round
    if (!(Number(qty) >= inst.minQty)) return;
    op.sent += 1;
    const answer = await this.place({
      symbol: symbolOf(coin),
      asset_class: 'crypto',
      side: sideWord(op.side),
      type: 'market',
      qty,
      time_in_force: 'gtc',
      position_effect: 'open',
    });
    if (answer.ok) {
      const order = await this.venue.settle(answer.order.id);
      const filled = Number(order?.filled_qty ?? 0);
      if (filled > 0) {
        op.seen += filled;
        this.fills = (this.fills ?? 0) + 1;
      }
      this.log(`BUKA ${op.side > 0 ? 'long' : 'short'} ${coin} ${short(filled)} dari ${short(qty)} @ ${short(order?.avg_fill_price)} (order ${op.sent}/${op.slices})${order?.reason ? ` ${order.reason}` : ''}`);
      // The venue restarted under the order: a new number at once, not a minute later.
      if (order?.reason === 'venue_restart') op.nextAt = this.now();
    } else if (answer.reason !== 'unknown') {
      op.refused += 1;
      if (answer.reason === 'size_cap') op.scale *= 0.85;
      if (op.refused >= 6) return this.endOpening(coin, `ditolak ${op.refused} kali (${answer.reason})`);
    }
    this.save();
    // What has just been opened gets its stop before anything else happens.
    await this.protect(coin);
  }

  // ---------------------------------------------------------------- status

  status(t, force = false) {
    if (!force && t - this.statusAt < LOOP.statusEveryMs) return;
    this.statusAt = t;
    const { equity } = this.account;
    const book = this.positions
      .map((p) => {
        const stop = this.state.coins[p.coin]?.stop;
        return `${p.side > 0 ? 'L' : 'S'} ${p.coin ?? p.symbol} ${((p.qty * this.markOf(p)) / equity).toFixed(2)}x ${pct(p.side * (this.markOf(p) / p.avg - 1), 1)} stop ${stop ? stop.toPrecision(5) : '-'}`;
      })
      .join(', ');
    const mood = this.state.banked ? ' | SKOR DIKUNCI' : this.state.restDay === utcDay(t) ? ' | ISTIRAHAT sampai 07:00 WIB' : ` | keputusan berikutnya ${wib(nextSlot(t))}`;
    this.log(
      `${wib(t)} WIB | ekuitas $${equity.toFixed(2)} | hari ini ${pct(this.dayReturn(equity, t))} | skor ${this.score(equity, t).toFixed(2)} (kunci ${this.bankText(t)}) | ${book || 'tanpa posisi'} | transaksi ${this.fills ?? '?'} | harga ${this.prices.ageMs() < RULES.maxPriceAgeMs ? 'OK' : 'TUA'}${mood}`,
    );
  }
}
