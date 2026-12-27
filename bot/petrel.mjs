// Storm Petrel, the live bot. Paper trading on predicted.gg only.
//
//   $env:RACE_COMMIT8='<first 8 of the submitted commit>'; node --env-file=<env file with CT_API_KEY> bot/petrel.mjs
//
// Ctrl+C stops it: positions stay open under their resting stops, and the same command carries on.

import { pathToFileURL } from 'node:url';
import { LOOP, RACE } from './config.mjs';
import { Engine } from './engine.mjs';
import { checkCommit, fileStore, haltTime, holdLock, makeClients, makeLog, paths, realSleep } from './setup.mjs';

/** Runs an engine until the race is over. No error inside a round ever ends the loop. */
export async function run(engine, { log, now, sleep, tickMs = LOOP.tickMs, busyTickMs = LOOP.busyTickMs }) {
  for (;;) {
    try {
      await engine.start();
      break;
    } catch (err) {
      if (err.status === 401 || err.status === 403) throw new Error('predicted.gg menolak kunci API. Periksa file .env.');
      log(`belum tersambung: ${err.message}; coba lagi 20 detik`);
      await sleep(20_000);
    }
  }
  let last = now();
  while (!engine.done) {
    const gap = now() - last;
    if (gap > 180_000) log(`laptop tertidur atau tersendat ${Math.round(gap / 60_000)} menit, lanjut dari keadaan di venue`);
    last = now();
    try {
      await engine.tick();
    } catch (err) {
      log(`putaran ini gagal: ${err.message}`);
    }
    if (!engine.done) await sleep(engine.busy ? busyTickMs : tickMs);
  }
}

async function main() {
  const key = process.env.CT_API_KEY?.trim();
  if (!key) throw new Error('CT_API_KEY tidak ada. Jalankan dengan --env-file=<file .env>');
  const commit8 = checkCommit();
  await holdLock();

  const files = paths();
  const log = makeLog(files.log, key, Date.now);
  log(`Storm Petrel mulai. Tanda order mf1.${commit8}.n. Uang kertas, bukan uang sungguhan.`);
  if (Date.now() < RACE.opens) throw new Error('lomba belum dibuka');

  const engine = new Engine({
    ...makeClients({ key, log }),
    store: fileStore(files.state),
    now: Date.now,
    sleep: realSleep,
    log,
    commit8,
    haltedAt: () => haltTime(files.halt),
  });
  // Errors inside a round are caught there. One from anywhere else must not end the night's watch either.
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    process.on(event, (err) => log(`kesalahan tak terduga, bot tetap berjalan: ${err?.stack ?? err}`));
  }
  process.on('SIGINT', () => {
    log('Dihentikan dengan Ctrl+C. Posisi tetap terbuka dan dijaga stop di server predicted.gg.');
    process.exit(0);
  });
  await run(engine, { log, now: Date.now, sleep: realSleep });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
