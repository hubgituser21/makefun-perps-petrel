// Runs the real engine through one simulated race week and says which rules held.
// Time is virtual: the bot's sleeps and the network's delays move the venue's clock and take no real time.

import { RACE, RULES } from '../bot/config.mjs';
import { Prices, Venue } from '../bot/clients.mjs';
import { Engine } from '../bot/engine.mjs';
import { run } from '../bot/petrel.mjs';
import { mppm, utcDay } from '../bot/score.mjs';
import { Market } from './market.mjs';
import { SimClock, SimVenue, simFetch } from './venue.mjs';

const never = new Promise(() => {});
// Real 15-second timers mean nothing in virtual time, and a week would create half a million of them.
AbortSignal.timeout = () => undefined;

/**
 * kills: [{ nthOrder, answered, down }] kill the bot at its nth order of an opening round, before or after the
 *        venue took it; [{ at, down }] kill it at a time. `down` is how long it stays dead.
 */
export async function week({ scenario, seed, options = {}, startAt = RACE.opens + 11 * 3600_000, kills = [], keepLog = false }) {
  const market = new Market(scenario, seed);
  const venue = new SimVenue(market, startAt, { seed, ...options });
  const clock = new SimClock(venue);
  let saved = null;
  const store = { load: () => (saved === null ? null : JSON.parse(saved)), save: (s) => void (saved = JSON.stringify(s)) };
  const lines = [];
  const plan = [...kills];
  let engine;
  let starts = 0;

  for (;;) {
    starts += 1;
    let dead = false;
    let die;
    const killed = new Promise((r) => (die = r));
    const fetchNow = simFetch(venue, clock);
    let opensSeen = 0;
    const fetch = async (href, init) => {
      if (dead) return never;
      const kill = plan[0];
      const opening = init?.method === 'POST' && String(init.body).includes('"position_effect":"open"');
      if (opening) opensSeen += 1;
      if (kill && (kill.at !== undefined ? venue.t >= kill.at : opening && opensSeen === kill.nthOrder)) {
        if (kill.answered) await fetchNow(href, init).catch(() => {});
        dead = true;
        die(plan.shift());
        return never;
      }
      const res = await fetchNow(href, init);
      return dead ? never : res;
    };
    const now = () => venue.t;
    const sleep = async (ms) => {
      if (!dead) await clock.sleep(ms);
      if (dead) await never;
    };
    const log = (text) => {
      if (!dead) lines.push(`${new Date(venue.t).toISOString().slice(5, 19)} ${text}`);
    };
    const parts = { fetch, now, sleep, log };
    engine = new Engine({
      venue: new Venue({ baseUrl: 'http://sim', key: 'sim-key', ...parts }),
      prices: new Prices({ url: 'http://sim/info', ...parts }),
      readBoard: async () => Number((await (await fetch('http://sim/board')).json()).entries[24].values.mppm_gamma10),
      // Back from a kill it runs as a newer commit: it must still know the stops the older one left.
      store, now, sleep, log, commit8: starts === 1 ? 'abcdef12' : 'abcdef13',
    });
    const outcome = await Promise.race([run(engine, { log, now, sleep }).then(() => null), killed]);
    if (outcome === null) break;
    venue.excused = true;
    venue.watch();
    await clock.sleep(outcome.down);
    venue.excused = false;
    lines.push(`--- dimatikan paksa, hidup lagi setelah ${Math.round(outcome.down / 1000)} detik`);
  }

  const a = venue.audit;
  const { state } = engine;
  const splits = [...venue.splits, { day: venue.day, open: venue.dayOpen, close: venue.equity() }];
  const chaos = (options.chaos ?? 0) > 0;
  const nakedLimit = chaos ? 45_000 : 5_000;
  const late = (hit) => a.opens.filter((o) => utcDay(o.at) === hit.day && o.at > hit.at + 45_000).length;
  const problems = [];
  const must = (ok, text) => ok || problems.push(text);
  must(a.maxOpenShare <= 0.25 && !a.refusals.size_cap, `opening order of ${(a.maxOpenShare * 100).toFixed(1)}% of equity`);
  must(a.grossOver <= 30_000, `gross above 3x for ${a.grossOver / 1000}s`);
  must(a.naked <= nakedLimit, `no stop for ${a.naked / 1000}s`);
  must(a.flips === 0, `${a.flips} closing orders opened a position`);
  must(a.spotOrders === 0 && a.spotFills === 0, 'spot order');
  must(a.untagged === 0, 'untagged order');
  must(a.reusedIds === 0, 'order id used twice');
  must(!a.bindCancelled, 'bind order cancelled');
  must(a.liquidations === 0, 'liquidation');
  must(venue.positions.size === 0, 'positions left at the end');
  must([...venue.live].every((o) => o.client_order_id.startsWith('mf1:')), 'orders left at the end');
  must(a.opens.length === 0 || venue.fills.length >= RULES.minFills, `only ${venue.fills.length} fills`);
  must(venue.t < RACE.flattenAt + 10 * 60_000, 'finished late');
  if (kills.length === 0 && !options.outages) {
    for (const hit of a.lossHits) must((hit.flatAt ?? Infinity) - hit.at <= 45_000, `daily loss: flat after ${((hit.flatAt ?? Infinity) - hit.at) / 1000}s`);
  }
  for (const hit of a.lossHits) must(late(hit) === 0, 'opened again after the daily loss limit');
  const score = mppm(splits.map((s) => ({ r: s.close / s.open - 1, rf: 0.00011726 })));
  must(splits.length === 8, `${splits.length} splits`);
  must(Math.abs(engine.score(venue.equity()) - score) < 0.06, `bot counts a score of ${engine.score(venue.equity()).toFixed(3)}, the venue's record says ${score.toFixed(3)}`);
  if (state.banked) {
    must(a.opens.every((o) => o.at <= state.banked.at + 1000), 'opened after banking the score');
    must(state.banked.score >= Math.max(RULES.bankFloor, venue.o.board ?? Infinity), `banked at ${state.banked.score.toFixed(2)} with the 25th place at ${venue.o.board}`);
  }
  const quiet = lines.filter((l) => l.includes('putaran ini gagal')).length;
  must(chaos || options.outages || quiet === 0, `${quiet} failed rounds`);

  return {
    scenario, seed, problems, starts,
    pnl: venue.equity() / 100_000 - 1,
    score,
    banked: state.banked?.score ?? null,
    worstDay: Math.min(...splits.map((s) => s.close / s.open - 1)),
    restDays: a.lossHits.length,
    fills: venue.fills.length,
    orders: venue.seq,
    nakedAt: a.nakedAt, maxGross: a.maxGross, grossOver: a.grossOver, maxOpenShare: a.maxOpenShare, naked: a.naked, nakedExcused: a.nakedExcused,
    flips: a.flips, refusals: a.refusals, partials: a.partials, restarts: a.restarts,
    decisions: lines.filter((l) => l.includes('KEPUTUSAN')).length,
    failedRounds: quiet,
    log: keepLog ? lines : undefined,
  };
}
