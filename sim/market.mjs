// Made-up prices for the tests: seven coins, one price every 15 seconds, from 50 hours before the race to its end.

import { RACE } from '../bot/config.mjs';

export const STEP = 15_000;
const HOUR = 3600_000;
const BAR = 15 * 60_000;

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const gauss = (r) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());

export const SPECS = {
  BTC: { price: 49500, vol: 0.024, priceStep: '0.1', qtyStep: '0.00001', minuteVolume: 1_000_000, book: 6_000_000 },
  ETH: { price: 1590, vol: 0.034, priceStep: '0.01', qtyStep: '0.0001', minuteVolume: 160_000, book: 3_000_000 },
  SOL: { price: 60.2, vol: 0.042, priceStep: '0.0001', qtyStep: '0.01', minuteVolume: 75_000, book: 1_500_000 },
  ZEC: { price: 811, vol: 0.075, priceStep: '0.0001', qtyStep: '0.01', minuteVolume: 60_000, book: 500_000 },
  HYPE: { price: 69.1, vol: 0.055, priceStep: '0.0001', qtyStep: '0.01', minuteVolume: 56_000, book: 700_000 },
  XRP: { price: 0.806, vol: 0.036, priceStep: '0.000001', qtyStep: '1', minuteVolume: 10_000, book: 400_000 },
  NEAR: { price: 2.244, vol: 0.055, priceStep: '0.00001', qtyStep: '0.1', minuteVolume: 6_000, book: 150_000 },
};

// Drift in daily volatilities per day, volatility multiple, and what else happens.
const WEATHER = {
  naik: { drift: () => 0.9, vol: 1 },
  turun: { drift: () => -0.9, vol: 1 },
  datar: { drift: () => 0, vol: 0.5, pull: 0.02 },
  bergejolak: { drift: (h, k) => (Math.floor(h / 9 + k) % 2 ? 2.2 : -2.2), vol: 1.8 },
  lonjakan: { drift: () => 0.3, vol: 1, jumps: 10 },
  campuran: { drift: (h, k) => Math.sin(h / 17 + k * 1.7) * 1.4, vol: 1.2, jumps: 2 },
};
export const SCENARIOS = Object.keys(WEATHER);

export class Market {
  constructor(scenario, seed) {
    const w = WEATHER[scenario];
    const r = rng(seed * 7919 + scenario.length * 104729);
    this.from = Math.floor((RACE.opens - 50 * HOUR) / BAR) * BAR;
    this.steps = Math.ceil((RACE.closes + HOUR - this.from) / STEP);
    this.px = {};
    const sd = Math.sqrt(STEP / 86_400_000);
    const shared = Float64Array.from({ length: this.steps }, () => gauss(r));
    Object.entries(SPECS).forEach(([coin, spec], k) => {
      const path = new Float64Array(this.steps);
      const vol = spec.vol * w.vol;
      let x = Math.log(spec.price);
      const home = x;
      // Each jump moves the coin 15% inside one 15-minute candle: at once, or over five minutes.
      const jumps = Array.from({ length: w.jumps ?? 0 }, () => {
        const at = Math.floor(r() * this.steps);
        const over = r() < 0.5 ? 1 : 20;
        return { at, over, size: (r() < 0.5 ? -1 : 1) * Math.log(1.15) };
      }).filter((j) => j.at % 60 < 40);
      for (let i = 0; i < this.steps; i++) {
        const hours = (i * STEP) / HOUR;
        x += vol * sd * (0.6 * shared[i] + 0.8 * gauss(r)) + spec.vol * w.drift(hours, k) * (STEP / 86_400_000);
        if (w.pull) x += (home - x) * w.pull * (STEP / HOUR);
        for (const j of jumps) if (i >= j.at && i < j.at + j.over) x += j.size / j.over;
        path[i] = Math.exp(x);
      }
      this.px[coin] = path;
    });
  }

  index = (t) => Math.max(0, Math.min(this.steps - 1, Math.floor((t - this.from) / STEP)));
  mid = (coin, t) => this.px[coin][this.index(t)];

  candles(coin, from, to) {
    const rows = [];
    for (let t = Math.max(this.from, Math.floor(from / BAR) * BAR); t <= to; t += BAR) {
      const a = this.index(t);
      const b = this.index(Math.min(to, t + BAR - STEP));
      let h = -Infinity;
      let l = Infinity;
      for (let i = a; i <= b; i++) {
        h = Math.max(h, this.px[coin][i]);
        l = Math.min(l, this.px[coin][i]);
      }
      rows.push({ t, T: t + BAR - 1, s: coin, i: '15m', o: String(this.px[coin][a]), c: String(this.px[coin][b]), h: String(h), l: String(l), v: '1', n: 1 });
    }
    return rows;
  }
}
