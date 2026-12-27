// Storm Petrel's sandbox entrypoint. The live bot is bot/petrel.mjs and never runs here.
// This program has no network and one job: hand the bind receipt over, byte for byte, twice the same.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

type Bind = { handle?: string; order?: { client_order_id?: string }; receipt?: { signature?: string } };

const here = process.env.MAKEFUN_BOT_DIR ?? dirname(fileURLToPath(import.meta.url));
const out = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const bytes = readFileSync(join(here, 'PREDICTED.json'));
const bind = JSON.parse(bytes.toString('utf8')) as Bind;
if (!bind.handle || !bind.receipt?.signature || !/^mf1:[a-z2-7]{40}$/.test(bind.order?.client_order_id ?? '')) {
  console.error('PREDICTED.json does not hold a bind receipt');
  process.exit(1);
}
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'PREDICTED.json'), bytes);
console.log(`bind receipt of @${bind.handle}: ${bytes.length} bytes`);
