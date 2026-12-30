// The race score, computed the way RULES.txt states it:
//   MPPM(gamma) = 365 / (1 - gamma) * ln( mean over splits of ((1 + r) / (1 + rf)) ^ (1 - gamma) )
// over the UTC calendar days the window touches (eight, the first and last partial).

import { RACE } from './config.mjs';

const DAY = 86_400_000;
const GAMMA = 10;
// Full-day risk-free return seen in predicted.gg's own splits; used only for days it has not reported yet.
export const RF_DAY = 0.00011726;

const dayNames = new Map();
export function utcDay(ms) {
  const n = Math.floor(ms / DAY);
  if (!dayNames.has(n)) dayNames.set(n, new Date(n * DAY).toISOString().slice(0, 10));
  return dayNames.get(n);
}

/** The race's UTC days, with the share of each that lies inside the window. */
export function raceDays() {
  const days = [];
  for (let start = Math.floor(RACE.opens / DAY) * DAY; start < RACE.closes; start += DAY) {
    const from = Math.max(start, RACE.opens);
    const to = Math.min(start + DAY, RACE.closes);
    days.push({ day: utcDay(start), share: (to - from) / DAY });
  }
  return days;
}

export function mppm(splits, gamma = GAMMA) {
  if (splits.length === 0) return 0;
  let sum = 0;
  for (const { r, rf } of splits) {
    if (!(1 + r > 0)) return -100;
    sum += ((1 + r) / (1 + rf)) ** (1 - gamma);
  }
  return (365 / (1 - gamma)) * Math.log(sum / splits.length);
}

/**
 * The score if the bot went flat now and stayed flat.
 * `done` maps a finished day to its { r, rf }; `today` is the running day's return so far.
 */
export function projectedScore(done, todayKey, todayReturn) {
  return mppm(
    raceDays().map(({ day, share }) => {
      const rf = RF_DAY * share;
      if (day === todayKey) return { r: todayReturn, rf };
      const past = day < todayKey ? done[day] : null;
      return past ? { r: past.r, rf: past.rf ?? rf } : { r: 0, rf };
    }),
  );
}

/** What a score over the first `begun` splits, as the public board shows it, comes to at the end if the rest stay flat. */
export function scoreIfFlat(score, begun) {
  const all = raceDays().length;
  const k = 365 / (GAMMA - 1);
  return -k * Math.log((begun * Math.exp(-score / k) + (all - begun)) / all);
}

/** How many of the eight splits have begun by `ms`. */
export function splitsBegun(ms) {
  const today = utcDay(ms);
  return raceDays().filter(({ day }) => day <= today).length;
}
