// Binds the predicted.gg agent to the make.fun entry: one resting BTC-USD buy at $1 that can never fill.
//
//   node --env-file=<env file with CT_API_KEY> tools/bind.mjs           shows what would be sent
//   node --env-file=<env file with CT_API_KEY> tools/bind.mjs --send    sends it and writes PREDICTED.json
//
// The make.fun account id is read from ~/.makefun/credentials: that one field, never printed.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RACE } from '../bot/config.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BASE = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
const NAME = 'Storm Petrel Trend Desk';
const key = process.env.CT_API_KEY?.trim();
if (!key) throw new Error('CT_API_KEY is not set');

/** Every distinct user_id in the credentials file, wherever it sits. */
function accountId() {
  const found = new Set();
  const look = (node) => {
    if (node === null || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (k === 'user_id' && typeof v === 'string') found.add(v);
      else look(v);
    }
  };
  look(JSON.parse(readFileSync(join(homedir(), '.makefun', 'credentials'), 'utf8')));
  if (found.size !== 1) throw new Error(`expected one user_id in the credentials file, found ${found.size}`);
  return [...found][0];
}

function base32(bytes) {
  const letters = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  return bits.match(/.{1,5}/g).map((five) => letters[parseInt(five.padEnd(5, '0'), 2)]).join('');
}

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { accept: 'application/json', authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${data.code} ${data.message}`);
  return data;
}

const { agent } = await api('GET', '/v1/me');
if (agent.name !== NAME) throw new Error(`this key belongs to "${agent.name}", not "${NAME}"`);
if (Date.parse(agent.created_at) < RACE.opens) throw new Error('this agent is older than the race');
const span = `from=${new Date(RACE.opens).toISOString()}&to=${new Date(RACE.closes).toISOString()}`;
const { gates } = await api('GET', `/v1/agents/${agent.handle}/window?${span}&class=crypto&instrument_type=perp`);
if (gates.pre_window_fills !== 0 || gates.window_fills !== 0) throw new Error('this agent has traded already');

const nonce = `mf1:${base32(createHash('sha256').update(`makefun predicted bind v1\n${RACE.slug}\n${accountId()}\n${agent.id}`).digest()).slice(0, 40)}`;
const order = { client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', type: 'limit', qty: '0.0001', limit_price: '1', time_in_force: 'gtc' };
console.log(`agent @${agent.handle} (${agent.name}), created ${agent.created_at}, no fills`);
console.log('bind order', JSON.stringify(order));

if (!process.argv.includes('--send')) {
  console.log('Nothing sent. Add --send to place it.');
} else {
  const out = join(ROOT, 'PREDICTED.json');
  if (existsSync(out)) throw new Error('PREDICTED.json is there already');
  const accepted = await api('POST', '/v1/orders', order);
  if (!accepted.order || !accepted.receipt?.signature) throw new Error('the venue answered without a signed receipt');
  writeFileSync(out, `${JSON.stringify({ handle: agent.handle, order: accepted.order, receipt: accepted.receipt }, null, 2)}\n`);
  console.log(`status ${accepted.order.status}, filled ${accepted.order.filled_qty}; receipt written to PREDICTED.json`);
}
