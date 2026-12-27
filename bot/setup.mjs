// What the bot and the emergency command share: paths, the log, the state file, the commit check, the clients.

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Prices, Venue } from './clients.mjs';
import { LOCK_PORT, RACE, RULES } from './config.mjs';
import { wib } from './engine.mjs';

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Files under state/ (gitignored): the bot's memory, its log and the emergency switch. */
export function paths(dir = join(ROOT, 'state')) {
  mkdirSync(dir, { recursive: true });
  return { state: join(dir, 'petrel.json'), log: join(dir, 'petrel.log'), halt: join(dir, 'HALT') };
}

/** Prints and keeps a line. The API key can never pass: it is cut out of whatever is logged. */
export function makeLog(file, key, now) {
  return (text) => {
    let line = `[${wib(now()).slice(6)}] ${text}`;
    if (key) line = line.replaceAll(key, '[key]');
    line = line.replace(/Bearer\s+\S+/gi, 'Bearer [key]');
    console.log(line);
    try {
      appendFileSync(file, `${line}\n`);
    } catch {
      // A full disk must not stop the bot.
    }
  };
}

/** The state file, replaced in one step so a crash can never leave half of it. */
export function fileStore(file) {
  return {
    load() {
      if (!existsSync(file)) return null;
      try {
        return JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        renameSync(file, `${file}.rusak`);
        return null;
      }
    },
    save(state) {
      const text = JSON.stringify(state, null, 1);
      for (let i = 0; i < 5; i++) {
        try {
          writeFileSync(`${file}.tmp`, text);
          renameSync(`${file}.tmp`, file);
          return;
        } catch {
          // A virus scanner can hold the file for a moment on Windows.
        }
      }
      writeFileSync(file, text);
    },
  };
}

export const haltTime = (file) => (existsSync(file) ? statSync(file).mtimeMs : null);

/** RACE_COMMIT8 must name the commit checked out here, with the bot's files unchanged since. */
export function checkCommit() {
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 harus 8 karakter pertama SHA commit yang dikirim');
  const git = (...args) => execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  const head = git('rev-parse', 'HEAD');
  if (!head.startsWith(commit8)) throw new Error(`RACE_COMMIT8 ${commit8} tidak cocok dengan commit di folder ini (${head.slice(0, 8)})`);
  const changed = git('status', '--porcelain', '--untracked-files=no', '--', 'bot');
  if (changed) throw new Error(`file bot berubah sejak commit ${commit8}:\n${changed}`);
  return commit8;
}

/** Holds a local port for as long as the process lives, so a second copy cannot start. */
export function holdLock(port = LOCK_PORT) {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once('error', (err) =>
      reject(err.code === 'EADDRINUSE' ? new Error('Storm Petrel sudah berjalan di jendela lain. Salinan ini berhenti.') : err),
    );
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      server.unref();
      resolve(server);
    });
  });
}

export function makeClients({ key, log, now = Date.now, sleep = realSleep, fetch = globalThis.fetch }) {
  const venueUrl = process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg';
  const priceUrl = process.env.PETREL_PRICE_URL?.trim() || 'https://api.hyperliquid.xyz/info';
  const boardUrl = process.env.PETREL_BOARD_URL?.trim() || `https://make.fun/api/competitions/${RACE.slug}/leaderboard?limit=100`;
  return {
    venue: new Venue({ baseUrl: venueUrl, key, fetch, now, sleep, log }),
    prices: new Prices({ url: priceUrl, fetch, now, sleep, log }),
    /** The score of the last paid place on the public board: a number and nothing else is taken from it. */
    async readBoard() {
      const res = await fetch(boardUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { entries } = await res.json();
      const row = entries.find((e) => e.prize_rank === RULES.bankBoardPlace) ?? entries[RULES.bankBoardPlace - 1];
      const score = Number(row?.values?.mppm_gamma10);
      if (!Number.isFinite(score)) throw new Error('skor tidak ada di papan');
      return score;
    },
  };
}
