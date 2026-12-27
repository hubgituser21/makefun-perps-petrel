// The simulated venue behind a real HTTP port and in real time, for testing the shipped commands as they are:
// start them, kill them, start them again.
//
//   node sim/server.mjs [port] [strict|loose|flip]      then point the bot at it:
//   PREDICTED_API_URL=http://127.0.0.1:PORT PETREL_PRICE_URL=.../info PETREL_BOARD_URL=.../board

import { createServer } from 'node:http';
import { Market } from './market.mjs';
import { SimVenue } from './venue.mjs';

const port = Number(process.argv[2] ?? 48080);
const venue = new SimVenue(new Market('campuran', 7), Date.now(), { close: process.argv[3] ?? 'flip', chaos: 0.5, seed: 9 });
setInterval(() => venue.advance(Date.now()), 100);

createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    venue.advance(Date.now());
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    // What the test looks at: the venue's own record and audit.
    if (req.url === '/truth') {
      const live = [...venue.live].map((o) => `${o.client_order_id} ${o.type} ${o.side} ${o.symbol} ${o.qty}`);
      return res.end(JSON.stringify({ positions: [...venue.positions], live, fills: venue.fills.length, equity: venue.equity(), audit: venue.audit }));
    }
    try {
      const [status, data, headers = {}] = venue.request(req.method, `http://sim${req.url}`, body);
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(data));
    } catch {
      req.socket.destroy(); // the connection breaks
    }
  });
}).listen(port, '127.0.0.1', () => console.log(`simulated venue on ${port}`));
