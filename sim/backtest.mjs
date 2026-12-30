// The fixed rules on real 15-minute prices (Hyperliquid's public API, about the last 52 days), as overlapping
// race weeks. This is a sanity check, not evidence of an edge: about seven independent weeks fit in the data.
//
//   node sim/backtest.mjs <cache folder>

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { COINS, RULES } from '../bot/config.mjs';
import { mppm } from '../bot/score.mjs';
import { choose, rankCoins, stopDistance, trailingStop, trendOf, weightOf } from '../bot/signal.mjs';
import { rng } from './market.mjs';

const BAR = 900_000;
const DAY = 86_400_000;
const COST = 0.00065; // taker fee and slippage, each way
const FUNDING_BAR = 0.0000125 / 4;
const LISTED = ['BTC', 'ETH', 'SOL', 'ZEC', 'HYPE', 'XRP', 'NEAR', 'UNI'];

const dir = process.argv[2] ?? '.';
mkdirSync(dir, { recursive: true });
const data = {};
for (const coin of COINS) {
  const file = join(dir, `${coin}.json`);
  if (!existsSync(file)) {
    const endTime = Date.now();
    const res = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '15m', startTime: endTime - 52 * DAY, endTime } }),
    });
    writeFileSync(file, JSON.stringify((await res.json()).map((k) => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c }))));
    await new Promise((r) => setTimeout(r, 1500));
  }
  data[coin] = JSON.parse(readFileSync(file, 'utf8'));
}
const first = Math.max(...COINS.map((c) => data[c][0].t));
const last = Math.min(...COINS.map((c) => data[c].at(-1).t));
const at = Object.fromEntries(COINS.map((c) => [c, new Map(data[c].map((b, i) => [b.t, i]))]));

/** One race week from `start`, banked at a score of `level`. `toss` replaces every signal's sign with a random one. */
function raceWeek(coins, start, level, toss = null) {
  let cash = 1;
  let pos = {}; // coin -> { side, qty, avg, dist, best, stop }
  const splits = [];
  let dayOpen = 1;
  let rest = false;
  let banked = false;
  const price = (c, t, k = 'c') => data[c][at[c].get(t)]?.[k];
  const equity = (t) => cash + Object.entries(pos).reduce((a, [c, p]) => a + p.side * p.qty * ((price(c, t) ?? p.avg) - p.avg), 0);
  const close = (c, px) => {
    const p = pos[c];
    cash += p.side * p.qty * (px - p.avg) - p.qty * px * COST;
    delete pos[c];
  };
  for (let t = start; t < start + 7 * DAY; t += BAR) {
    for (const [c, p] of Object.entries(pos)) {
      const bar = data[c][at[c].get(t)];
      if (!bar) continue;
      const worst = p.side > 0 ? bar.l : bar.h;
      if (p.side * (worst - p.stop) <= 0) {
        close(c, p.side > 0 ? Math.min(p.stop, bar.o) : Math.max(p.stop, bar.o));
        continue;
      }
      cash -= p.side * p.qty * bar.c * FUNDING_BAR;
      p.best = p.side > 0 ? Math.max(p.best, bar.h) : Math.min(p.best, bar.l);
      p.stop = trailingStop(p.side, p.best, p.dist, p.stop);
    }
    const now = t + BAR;
    let e = equity(t);
    const live = [...splits, e / dayOpen - 1];
    const score = mppm([...live, ...Array(Math.max(0, 8 - live.length)).fill(0)].slice(0, 8).map((r) => ({ r, rf: 0.000117 })));
    if (!banked && score >= level) banked = true;
    if (e / dayOpen - 1 <= -RULES.dailyLoss) rest = true;
    if (banked || rest) for (const c of Object.keys(pos)) close(c, price(c, t) ?? pos[c].avg);

    const hour = (now % DAY) / 3600_000;
    if (!banked && !rest && (t === start || RULES.decisionHoursUtc.includes(hour))) {
      const trends = {};
      for (const c of coins) {
        const i = at[c].get(t);
        if (i === undefined) continue;
        const trend = trendOf(data[c].slice(Math.max(0, i - 200), i + 1), data[c][i].c, now);
        if (trend) trends[c] = toss ? { ...trend, score: Math.abs(trend.score) * (toss() < 0.5 ? -1 : 1) } : trend;
      }
      const held = Object.fromEntries(Object.entries(pos).map(([c, p]) => [c, p.side]));
      const plan = choose(rankCoins(trends), held);
      for (const c of plan.close) close(c, price(c, t) ?? pos[c].avg);
      e = equity(t);
      let room = RULES.grossOpenLimit - Object.entries(pos).reduce((a, [c, p]) => a + (p.qty * price(c, t)) / e, 0);
      for (const x of plan.open) {
        const px = price(x.coin, t);
        const w = Math.min(weightOf(x.dailyVol), Math.max(0, room));
        room -= w;
        if (w < 0.05) continue;
        const dist = stopDistance(x.dailyVol);
        cash -= w * e * COST;
        pos[x.coin] = { side: x.side, qty: (w * e) / px, avg: px, dist, best: px, stop: trailingStop(x.side, px, dist) };
      }
    }
    if (now % DAY === 0 || now >= start + 7 * DAY) {
      if (now >= start + 7 * DAY) for (const c of Object.keys(pos)) close(c, price(c, t) ?? pos[c].avg);
      e = equity(t);
      splits.push(e / dayOpen - 1);
      dayOpen = e;
      rest = false;
    }
  }
  return { score: mppm(splits.map((r) => ({ r, rf: 0.000117 }))), ret: equity(start + 7 * DAY - BAR) - 1, banked };
}

const starts = [];
for (let s = Math.ceil((first + 2.2 * DAY) / BAR) * BAR; s + 7 * DAY <= last; s += 6 * 3600_000) starts.push(s);
const show = (name, runs) => {
  const s = runs.map((r) => r.score).sort((a, b) => a - b);
  const ret = runs.map((r) => r.ret).sort((a, b) => a - b);
  const q = (a, p) => a[Math.floor(p * (a.length - 1))];
  console.log(
    name.padEnd(30), `${runs.length} minggu | skor ${[5, 8, 10, 12].map((k) => `>= ${k}: ${((100 * s.filter((x) => x >= k).length) / s.length).toFixed(0)}%`).join(', ')}`,
    `| skor > 0: ${((100 * s.filter((x) => x > 0).length) / s.length).toFixed(0)}% | median untung ${(100 * q(ret, 0.5)).toFixed(1)}%`,
    `| terburuk ${(100 * ret[0]).toFixed(1)}% | terbaik ${(100 * ret.at(-1)).toFixed(1)}%`,
  );
};
console.log(`data ${new Date(first).toISOString().slice(0, 10)} sampai ${new Date(last).toISOString().slice(0, 10)}, minggu saling tumpang tindih`);
// The board of a past week cannot be known, so fixed levels stand in for the one that follows it.
const toss = (level) => [1, 2, 3, 4].flatMap((k) => starts.map((s, i) => raceWeek(LISTED, s, level, rng(k * 1000 + i))));
for (const level of [3.5, 5, 9, 12.6, Infinity]) {
  const name = level === Infinity ? 'tanpa kunci' : `kunci ${level}`;
  show(name, starts.map((s) => raceWeek(LISTED, s, level)));
  show(`${name}, arah acak`, toss(level));
}
