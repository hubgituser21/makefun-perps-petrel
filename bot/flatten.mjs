// Emergency stop: closes every position and cancels every order except the bind order.
// It also leaves a HALT file, so a running bot opens nothing more until --resume.
//
//   $env:RACE_COMMIT8='<commit>'; node --env-file=<env file> bot/flatten.mjs
//   node bot/flatten.mjs --resume

import { rmSync, writeFileSync } from 'node:fs';
import { Engine } from './engine.mjs';
import { checkCommit, makeClients, makeLog, paths, realSleep } from './setup.mjs';

const files = paths();

if (process.argv.includes('--resume')) {
  rmSync(files.halt, { force: true });
  console.log('Perintah darurat dicabut. Bot boleh membuka posisi lagi pada keputusan berikutnya.');
  process.exit(0);
}

try {
  const key = process.env.CT_API_KEY?.trim();
  if (!key) throw new Error('CT_API_KEY tidak ada. Jalankan dengan --env-file=<file .env>');
  const commit8 = checkCommit();
  const log = makeLog(files.log, key, Date.now);
  writeFileSync(files.halt, `${new Date().toISOString()}\n`);
  log('DARURAT: menutup semua posisi');

  // Its own memory, never the bot's file: numbers taken from the clock cannot meet the bot's small ones.
  const engine = new Engine({
    ...makeClients({ key, log }),
    store: { load: () => null, save: () => {} },
    now: Date.now,
    sleep: realSleep,
    log,
    commit8,
  });
  engine.state.n = Date.now();
  let flat = false;
  for (let i = 0; i < 10 && !flat; i++) {
    try {
      await engine.closeAll('perintah darurat', true);
      // An opening order a running bot had just sent may land a moment later: look again before saying so.
      await realSleep(4000);
      flat = await engine.closeAll('perintah darurat', true);
    } catch (err) {
      log(`percobaan ${i + 1}: ${err.message}`);
      await realSleep(3000);
    }
  }
  log(flat ? 'Semua posisi tertutup dan semua order dibatalkan, kecuali order bind.' : 'BELUM SEMUA TERTUTUP: jalankan perintah ini lagi.');
  process.exit(flat ? 0 : 1);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
