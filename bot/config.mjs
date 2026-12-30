// Every number Storm Petrel trades by. All but the banking level were fixed before the first order.
// The banking level was changed twice during the race (the reasons are next to it): on 28 December from a score
// of 3.5 to 5, and on 30 December from 5 to one that follows the public board.

export const RACE = {
  slug: 'predicted-perps-week-01',
  opens: Date.parse('2026-12-26T23:48:00Z'),
  closes: Date.parse('2027-01-02T23:48:00Z'),
  // Everything is closed 18 minutes before the deadline.
  flattenAt: Date.parse('2027-01-02T23:30:00Z'),
};

// Candidates. The ones predicted.gg does not list as a tradable perpetual are skipped at run time.
export const COINS = ['BTC', 'ETH', 'SOL', 'ZEC', 'HYPE', 'XMR', 'XRP', 'TAO', 'PUMP', 'NEAR', 'UNI', 'AAVE'];
export const symbolOf = (coin) => `${coin}-PERP.HYPERLIQUID`;
export const coinOf = (symbol) => /^([A-Z0-9]+)-PERP\.HYPERLIQUID$/.exec(symbol)?.[1] ?? null;

export const RULES = {
  // Decisions at 02:00 and 14:00 UTC (09:00 and 21:00 in Jakarta), plus one at the very first start.
  decisionHoursUtc: [2, 14],
  // A decision missed by less than this runs late; a later one waits for the next slot.
  lateDecisionMs: 6 * 3600_000,

  maxPositions: 3,
  minScore: 0.7,
  // A held coin stays while it ranks this high with the same sign.
  holdRank: 5,
  // Skip a coin whose funding costs our side more than this a day.
  maxFundingPerDay: 0.001,

  // Risk per position: equity x (5% / sqrt 3) / the coin's daily volatility, at most 1x equity.
  riskPerPosition: 0.05 / Math.sqrt(3),
  maxWeight: 1,
  // Hard ceiling 3x equity. New orders stop at 2.85x and holdings are trimmed back above 2.93x,
  // because a losing book gains leverage by itself.
  grossCeiling: 3,
  grossOpenLimit: 2.85,
  grossTrimAt: 2.93,

  // One opening order is at most 25% of equity on the venue; the bot stays under it.
  maxSliceWeight: 0.24,
  minSlices: 4,
  // An entry with fewer fills than this is thrown out of the race.
  minFills: 10,
  // Until that minimum is met, an opening round is cut into at least this many orders.
  firstRoundOrders: 12,
  sliceGapMs: 61_000,
  openingMs: 15 * 60_000,

  // Resting stop distance: 1.2 x daily volatility, trailing the best price, never moving back.
  stopVols: 1.2,
  // A trailing stop is replaced once it can move by this share of its distance.
  trailStep: 0.05,
  // The rest of an opening is dropped when the part already open has lost this share of the stop distance.
  abandonOpeningAt: 0.5,
  // Liquidation must stay at least this many stop distances away, or the position is cut.
  liquidationBuffer: 2,

  dailyLoss: 0.05,
  // Banking ends the race for this bot, so it must not come at a score the last paid place will outgrow. Fixed
  // levels did not keep up: 25th place would have ended at 0.2 on 27 December, 2.4 on the 28th and 7.4 on the
  // 30th had it stopped there, so a bot banked at 5 was all but certain to end unpaid. The level is now the higher of
  // the 25th place's score on the board, which is where it ends if it keeps its pace, and 1.2 x the score it
  // ends with if it never gains again. Without a recent reading of the board nothing is banked.
  bankBoardPlace: 25,
  bankBoardFactor: 1.2,
  bankBoardMaxAgeMs: 6 * 3600_000,
  // A guard against a wrong reading: what the 25th place already held on 30 December.
  bankFloor: 7.5,

  maxPriceAgeMs: 3 * 60_000,
  maxPriceGap: 0.01,
  // Give up on a position that could not be given a stop for this long, and close it.
  nakedLimitMs: 20_000,
};

export const LOOP = {
  tickMs: 15_000,
  busyTickMs: 5_000,
  priceEveryMs: 10_000,
  statusEveryMs: 5 * 60_000,
  windowEveryMs: 5 * 60_000,
  boardEveryMs: 3600_000,
  boardRetryMs: 10 * 60_000,
};

// A second copy of the bot cannot take this local port, so it refuses to start.
export const LOCK_PORT = 47613;
