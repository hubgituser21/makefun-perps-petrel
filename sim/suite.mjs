// The whole test programme: many simulated race weeks, a few at a time, at low priority.
//
//   node sim/suite.mjs [workers] [part/parts]     one line per group; exits 1 if any rule broke

import { availableParallelism, constants, setPriority } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { RACE } from '../bot/config.mjs';
import { SCENARIOS } from './market.mjs';
import { week } from './week.mjs';

const HOUR = 3600_000;
const START = RACE.opens + 14.2 * HOUR; // 27 December, 21:00 in Jakarta

function programme() {
  const cases = [];
  const add = (group, c) => cases.push({ group, startAt: START, ...c });
  const closes = ['strict', 'loose', 'flip'];

  for (const scenario of SCENARIOS) {
    for (let seed = 1; seed <= 6; seed++) {
      add(`tenang: ${scenario}`, { scenario, seed, options: { close: closes[seed % 3] } });
      add(`gangguan: ${scenario}`, { scenario, seed: seed + 100, options: { close: closes[seed % 3], chaos: 1 } });
    }
  }
  // Killed at every point of an opening round: before and after the venue took the order, back soon or late.
  for (let nth = 1; nth <= 12; nth++) {
    for (const answered of [false, true]) {
      const down = [4_000, 45_000, 10 * 60_000, 40 * 60_000][nth % 4];
      add('mati saat membuka posisi', {
        scenario: SCENARIOS[nth % SCENARIOS.length], seed: 200 + nth, kills: [{ nthOrder: nth, answered, down }],
        options: { close: closes[nth % 3], chaos: nth % 2 },
      });
    }
  }
  for (let seed = 1; seed <= 6; seed++) {
    const day = RACE.opens + (1 + seed * 0.7) * 24 * HOUR;
    add('mati berkali-kali', {
      scenario: SCENARIOS[seed - 1], seed: 300 + seed, options: { chaos: 1, close: closes[seed % 3] },
      kills: [{ at: day, down: 3 * HOUR }, { nthOrder: 2, answered: true, down: 20_000 }, { at: day + 20 * HOUR, down: 9 * HOUR }, { at: day + 40 * HOUR, down: 60_000 }],
    });
    add('internet putus', {
      scenario: SCENARIOS[seed - 1], seed: 400 + seed,
      options: { close: closes[seed % 3], outages: [[START + 3 * 60_000, START + 9 * 60_000], [day, day + HOUR], [day + 30 * HOUR, day + 37 * HOUR]] },
    });
    add('pasar tipis (volume_cap)', { scenario: SCENARIOS[seed - 1], seed: 500 + seed, options: { thin: 40, close: closes[seed % 3] } });
    add('harga rusak', {
      scenario: SCENARIOS[seed - 1], seed: 600 + seed,
      options: { feed: [[START + 2 * 60_000, START + 14 * 60_000, ['down', 'frozen', 'off'][seed % 3]], [day, day + 2 * HOUR, 'frozen'], [day + 5 * HOUR, day + 6 * HOUR, 'off']], noCandles: seed % 2 ? ['HYPE'] : [] },
    });
    add('funding mahal', { scenario: SCENARIOS[seed - 1], seed: 700 + seed, options: { funding: { ZEC: 0.0004, HYPE: -0.0004, BTC: 0.0001 } } });
    add('skor dikunci', { scenario: 'naik', seed: 800 + seed, options: { board: [1, 9, null][seed % 3], chaos: seed % 2 } });
  }
  return cases;
}

if (isMainThread) {
  try {
    setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Fine without.
  }
  const [part, parts] = (process.argv[3] ?? '1/1').split('/').map(Number);
  const cases = programme().filter((_, i) => i % parts === part - 1);
  const workers = Math.max(1, Math.min(Number(process.argv[2]) || 6, Math.floor(availableParallelism() / 2)));
  const results = [];
  let next = 0;
  const began = Date.now();
  await Promise.all(
    Array.from({ length: workers }, () => new Promise((resolve, reject) => {
      const w = new Worker(fileURLToPath(import.meta.url));
      const feed = () => (next < cases.length ? w.postMessage(cases[next++]) : w.terminate().then(resolve));
      w.on('message', (r) => {
        results.push(r);
        feed();
      });
      w.on('error', reject);
      feed();
    })),
  );

  const groups = Map.groupBy(results, (r) => r.group);
  const worst = (rs, f) => Math.max(...rs.map(f));
  console.log('kelompok'.padEnd(28), 'minggu gagal | posisi maks  order maks  tanpa stop  balik arah  hari istirahat  dikunci');
  for (const group of new Set(cases.map((c) => c.group))) {
    const rs = groups.get(group);
    console.log(
      group.padEnd(28), String(rs.length).padStart(6), String(rs.filter((r) => r.problems.length).length).padStart(5), '|',
      `${worst(rs, (r) => r.maxGross).toFixed(2)}x`.padStart(10), `${(worst(rs, (r) => r.maxOpenShare) * 100).toFixed(1)}%`.padStart(11),
      `${(worst(rs, (r) => r.naked) / 1000).toFixed(1)}s`.padStart(11), String(worst(rs, (r) => r.flips)).padStart(11),
      String(rs.reduce((a, r) => a + r.restDays, 0)).padStart(15), String(rs.filter((r) => r.banked !== null).length).padStart(8),
    );
  }
  const bad = results.filter((r) => r.problems.length);
  for (const r of bad) console.log(`GAGAL ${r.group} ${r.scenario} seed ${r.seed}: ${r.problems.join('; ')}`);
  console.log(`\n${results.length} minggu lomba, ${bad.length} gagal, ${Math.round((Date.now() - began) / 1000)} detik`);
  console.log(`gross di atas 3x paling lama ${worst(results, (r) => r.grossOver) / 1000}s; transaksi paling sedikit ${Math.min(...results.map((r) => r.fills))}`);
  process.exit(bad.length ? 1 : 0);
} else {
  parentPort.on('message', async (c) => {
    try {
      parentPort.postMessage({ ...(await week(c)), group: c.group });
    } catch (err) {
      parentPort.postMessage({ group: c.group, scenario: c.scenario, seed: c.seed, problems: [`crash: ${err.stack}`], maxGross: 0, maxOpenShare: 0, naked: 0, flips: 0, restDays: 0, banked: null, grossOver: 0, fills: 0 });
    }
  });
}
