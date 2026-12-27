// Tests the shipped commands as real processes against sim/server.mjs, in real time (about five minutes):
// killed in the middle of an opening, started again, a second copy refused, then the emergency command.
// Run it from a clone, never from a folder whose state/ belongs to a live bot.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
if (existsSync(join(root, 'state', 'petrel.json'))) throw new Error('state/ is in use here: run this from a fresh clone');
const port = 48080 + Math.floor(Math.random() * 500);
const key = 'sim-key-0123456789';
const base = `http://127.0.0.1:${port}`;
const env = {
  ...process.env, CT_API_KEY: key, PREDICTED_API_URL: base, PETREL_PRICE_URL: `${base}/info`, PETREL_BOARD_URL: `${base}/board`,
  RACE_COMMIT8: execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).slice(0, 8),
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
function start(name, file, args = [], extra = {}) {
  const child = spawn(process.execPath, [join(root, file), ...args], { env: { ...env, ...extra }, windowsHide: true });
  child.text = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (child.text += d));
  child.over = new Promise((r) => child.on('exit', (code) => r(code)));
  child.name = name;
  children.push(child);
  return child;
}
const truth = async () => (await fetch(`${base}/truth`)).json();
async function until(what, test, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await test()) return;
    await sleep(500);
  }
  throw new Error(`timed out: ${what}`);
}
const covered = (t) => t.positions.every(([symbol, p]) => {
  const stops = t.live.filter((o) => o.includes(' stop ') && o.includes(` ${symbol} `) && o.includes(p.qty > 0 ? ' sell ' : ' buy '));
  return Math.abs(stops.reduce((a, o) => a + Number(o.split(' ').at(-1)), 0) - Math.abs(p.qty)) < Math.abs(p.qty) * 0.001;
});
const results = [];
const check = (name, ok) => results.push([ok ? 'ok   ' : 'GAGAL', name]);

try {
  start('venue', 'sim/server.mjs', [String(port), 'flip']);
  await until('venue', () => truth().then(() => true, () => false), 10_000);

  const wrong = start('wrong commit', 'bot/petrel.mjs', [], { RACE_COMMIT8: '00000000' });
  check('refuses a commit tag that is not this commit', (await wrong.over) === 1 && wrong.text.includes('tidak cocok'));

  const first = start('first', 'bot/petrel.mjs');
  await until('a second round of opening orders', async () => (await truth()).fills >= 5, 180_000);
  first.kill('SIGKILL');
  await first.over;
  const dead = await truth();
  console.log(`killed with ${dead.fills} fills, ${dead.positions.length} positions, stops cover them: ${covered(dead)}`);
  await sleep(4000);

  const second = start('second', 'bot/petrel.mjs');
  await sleep(8000);
  const third = start('third', 'bot/petrel.mjs');
  check('a second copy refuses to start', (await third.over) === 1 && third.text.includes('sudah berjalan'));
  await until('the opening to finish', () => (second.text.match(/pembukaan \w+ selesai/g) ?? []).length >= dead.positions.length, 400_000);
  await sleep(3000);
  let t = await truth();
  check('carried on after the kill, every position under its stops', t.positions.length > 0 && covered(t));
  check('no second opening round after the restart', !second.text.includes('KEPUTUSAN'));
  check('at least 10 fills from the first opening', t.fills >= 10);

  const flatten = start('flatten', 'bot/flatten.mjs');
  check('emergency command ends well', (await flatten.over) === 0);
  await sleep(25_000);
  t = await truth();
  check('flat, only the bind order left, with the bot still running', t.positions.length === 0 && t.live.length === 1 && t.live[0].startsWith('mf1:'));
  check('nothing flipped, no spot order, no reused id, bind order untouched', t.audit.flips + t.audit.spotOrders + t.audit.reusedIds === 0 && !t.audit.bindCancelled);
  check('no opening order above 25% of equity', t.audit.maxOpenShare <= 0.25 && !t.audit.refusals.size_cap);
  second.kill('SIGKILL');
  const resume = start('resume', 'bot/flatten.mjs', ['--resume']);
  check('--resume lifts the halt', (await resume.over) === 0 && !existsSync(join(root, 'state', 'HALT')));
  const printed = children.map((c) => c.text).join('') + readFileSync(join(root, 'state', 'petrel.log'), 'utf8');
  check('the key is in no log', !printed.includes(key) && !/Bearer (?!\[key\])/.test(printed));
  console.log(second.text.split('\n').slice(0, 45).join('\n'));
  console.log('--- emergency command\n' + flatten.text);
} catch (err) {
  check(err.message, false);
  for (const c of children.slice(1)) console.log(`--- ${c.name}\n${c.text.slice(-2500)}`);
} finally {
  for (const c of children) c.kill('SIGKILL');
}
for (const [ok, name] of results) console.log(ok, name);
process.exit(results.every(([ok]) => ok === 'ok   ') ? 0 : 1);
