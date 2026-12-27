// The strategy as pure functions: no clock, no network, no state. The bot, the tests and the backtest share it.

import { RULES } from './config.mjs';

const BAR = 15 * 60_000;
const DAY = 86_400_000;

/**
 * Trend score of one coin from its 15-minute candles ([{ t, o, c }], oldest first) and its price now.
 * score = ln(price now / price 24 hours ago) / daily volatility of the last 48 hours.
 * Returns null when the candles are too few or too old to trust.
 */
export function trendOf(candles, priceNow, now) {
  const bars = candles.filter((b) => b.t > now - 2 * DAY - BAR && b.t <= now && b.o > 0 && b.c > 0);
  if (bars.length < 150 || !(priceNow > 0)) return null;
  if (now - bars[bars.length - 1].t > 2 * BAR) return null;

  const rets = [];
  for (let i = 1; i < bars.length; i++) rets.push(Math.log(bars[i].c / bars[i - 1].c));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  const dailyVol = Math.sqrt(variance * 96);
  if (!(dailyVol > 0)) return null;

  const then = now - DAY;
  const bar = bars.findLast((b) => b.t <= then);
  if (!bar || then - bar.t > 2 * BAR) return null;
  const share = Math.min(1, (then - bar.t) / BAR);
  const priceThen = bar.o + (bar.c - bar.o) * share;
  return { score: Math.log(priceNow / priceThen) / dailyVol, dailyVol };
}

/** Coins by strength of trend. One whose hourly funding costs our side too much a day is left out. */
export function rankCoins(trends) {
  return Object.entries(trends)
    .map(([coin, x]) => ({ coin, side: Math.sign(x.score), strength: Math.abs(x.score), ...x }))
    .filter((x) => x.side !== 0 && x.side * (x.fundingHourly ?? 0) * 24 <= RULES.maxFundingPerDay)
    .sort((a, b) => b.strength - a.strength || a.coin.localeCompare(b.coin));
}

/**
 * What to hold from now on.
 * `held` maps coin -> side (+1 long, -1 short). `unknown` lists held coins that had no data: they are kept.
 */
export function choose(ranked, held, unknown = []) {
  const keep = [];
  const close = [];
  for (const [coin, side] of Object.entries(held)) {
    const place = ranked.findIndex((x) => x.coin === coin);
    const good = place >= 0 && place < RULES.holdRank && ranked[place].side === side;
    if (good || unknown.includes(coin)) keep.push(coin);
    else close.push(coin);
  }
  const open = ranked
    .slice(0, RULES.maxPositions)
    .filter((x) => x.strength > RULES.minScore && !keep.includes(x.coin))
    .slice(0, Math.max(0, RULES.maxPositions - keep.length));
  return { keep, close, open };
}

/** Position size as a multiple of equity. */
export const weightOf = (dailyVol) => Math.min(RULES.maxWeight, RULES.riskPerPosition / dailyVol);

/** Stop distance as a fraction of price. */
export const stopDistance = (dailyVol) => Math.min(0.5, RULES.stopVols * dailyVol);

/** The stop a position should have, given the best price since entry and the tightest stop so far. */
export function trailingStop(side, best, distance, tightest = null) {
  const level = best * (1 - side * distance);
  if (tightest === null) return level;
  return side > 0 ? Math.max(level, tightest) : Math.min(level, tightest);
}

const decimalsOf = (text) => (String(text).split('.')[1] ?? '').length;

/** `value` rounded down to a multiple of `increment`, as a decimal string. */
export function floorTo(value, increment) {
  const step = Number(increment);
  return (Math.floor(value / step + 1e-9) * step).toFixed(decimalsOf(increment));
}

/** A price the venue takes: a multiple of the increment with at most five significant figures, or whole. */
export function priceText(price, increment) {
  const inc = Number(increment);
  const fiveFigures = 10 ** (Math.floor(Math.log10(price)) - 4);
  const step = Math.max(inc, Math.min(1, fiveFigures));
  const decimals = Math.max(0, Math.round(-Math.log10(step)));
  return (Math.round(price / step) * step).toFixed(decimals);
}

/** The latest scheduled decision at or before `now`. */
export function lastSlot(now) {
  const midnight = Math.floor(now / DAY) * DAY;
  const slots = [-DAY, 0].flatMap((d) => RULES.decisionHoursUtc.map((h) => midnight + d + h * 3600_000));
  return Math.max(...slots.filter((t) => t <= now));
}

export function nextSlot(now) {
  const midnight = Math.floor(now / DAY) * DAY;
  const slots = [0, DAY].flatMap((d) => RULES.decisionHoursUtc.map((h) => midnight + d + h * 3600_000));
  return Math.min(...slots.filter((t) => t > now));
}
