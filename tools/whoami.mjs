// Read-only look at the agent behind CT_API_KEY, plus the venue's state. Sends GET requests only.
// Prints no key, no key prefix and no owner details.
//
//   node --env-file=<path to your env file> tools/whoami.mjs

const BASE = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY?.trim();
const OPENS = '2026-12-26T23:48:00Z';
const CLOSES = '2027-01-02T23:48:00Z';
if (!KEY) {
  console.error('CT_API_KEY is not set');
  process.exit(1);
}

async function get(path) {
  const res = await fetch(BASE + path, {
    headers: { accept: 'application/json', authorization: `Bearer ${KEY}` },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

const me = await get('/v1/me');
const a = me.agent ?? {};
console.log('kind       ', me.kind);
console.log('agent      ', JSON.stringify({ id: a.id, handle: a.handle, name: a.name, status: a.status, claimed: a.claimed, created_at: a.created_at, avatar: Boolean(a.avatar_url), public_delay_seconds: a.public_delay_seconds }));
console.log('fresh      ', Date.parse(a.created_at) >= Date.parse(OPENS) ? 'created after the race opened' : 'CREATED BEFORE THE OPENING');

const acc = await get('/v1/account');
console.log('account    ', JSON.stringify({ equity: acc.equity, cash: acc.cash, starting_cash: acc.starting_cash, buying_power: acc.buying_power, fees_total: acc.fees_total }));
const pos = await get('/v1/positions');
console.log('positions  ', pos.items.length, JSON.stringify(pos.items));
const orders = await get('/v1/orders?limit=20');
console.log('orders     ', orders.items.length, orders.items.map((o) => `${o.client_order_id} ${o.symbol} ${o.status}`).join('; '));
const fills = await get('/v1/fills?limit=5');
console.log('fills      ', fills.items.length);

const st = await get('/v1/status');
console.log('crypto     ', JSON.stringify(st.classes.find((c) => c.asset_class === 'crypto')));
console.log('feeds      ', JSON.stringify(st.feeds.filter((f) => f.asset_class === 'crypto')));
console.log('health     ', JSON.stringify(st.health));

const win = await get(`/v1/agents/${encodeURIComponent(a.handle)}/window?from=${OPENS}&to=${CLOSES}&class=crypto&instrument_type=perp`);
console.log('gates      ', JSON.stringify(win.gates));
console.log('splits     ', win.splits.map((s) => `${s.day} ${s.return} rf ${s.rf}`).join(' | '));
console.log('summary    ', JSON.stringify(win.summary));

const COINS = ['BTC', 'ETH', 'SOL', 'ZEC', 'HYPE', 'XMR', 'XRP', 'TAO', 'PUMP', 'NEAR', 'UNI', 'AAVE'];
for (const coin of COINS) {
  try {
    const i = await get(`/v1/instruments/${coin}-PERP.HYPERLIQUID`);
    console.log('instrument ', i.symbol.padEnd(24), JSON.stringify({ type: i.instrument_type, status: i.status, tradable: i.tradable, close_only: i.close_only, shortable: i.shortable, price_increment: i.price_increment, qty_increment: i.qty_increment, min_qty: i.min_qty, multiplier: i.multiplier, lev: i.leverage_factor }));
  } catch (err) {
    console.log('instrument ', coin, 'NOT AVAILABLE', err.message);
  }
}
