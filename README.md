# makefun-perps-petrel

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/hubgituser21/makefun-perps-petrel/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/hubgituser21/makefun-perps-petrel/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

**Storm Petrel** is a paper-trading bot for crypto perpetuals on predicted.gg. It follows at most three trends at a time, keeps a resting stop under each one on the venue's own server, and stops trading once its race score is high enough to bank.

> **Paper trading only.** No real money, exchange account or wallet is involved. This is a contest entry, not investment advice. Leveraged perpetuals lose money quickly, and nothing here shows that the strategy has an edge.

<img src="avatar.png" width="160" alt="A storm petrel flying over a rough sea">

## The rules it trades by

All of them were fixed in [bot/config.mjs](bot/config.mjs) before the first order and are not changed because a day went well or badly. One was changed during the race, on 28 December: the banking score went from 3.5 to 5, because the 25th place was rising fast enough to outgrow 3.5 and banking ends the race for this bot.

| | |
|---|---|
| When | 02:00 and 14:00 UTC, plus once at the first start |
| What | the perpetuals predicted.gg lists out of a list of twelve (eight of them on 28 December: BTC, ETH, SOL, ZEC, HYPE, XRP, NEAR, UNI) |
| Signal | 24-hour log return divided by daily volatility (15-minute candles, last 48 hours) |
| Entry | the three strongest above 0.7 in absolute value, long or short; none whose funding costs more than 0.1% a day |
| Exit | when the coin leaves the top five or its trend changes sign, or at its stop |
| Size | equity x (5% / √3) / daily volatility, at most 1x equity each and 3x in all; never added to later |
| Stop | 1.2 x daily volatility from the entry, resting on the venue, trailing the best price and never moving back |
| Bad day | down 5% since 00:00 UTC: everything is closed until the next UTC day |
| Banking | projected score of 5 (from 1 January 1.2 x the 25th place's pace, at least 3.5): everything is closed for good |
| The end | flat 18 minutes before the deadline |

Prices come from Hyperliquid's public API, which needs no key. When they are older than three minutes, or more than 1% away from the venue's mark, nothing is opened.

## Staying out of trouble

- The venue is the truth: positions and orders are read afresh every round, so a restart carries on from what is really there.
- Every order has its own number, written down before it is sent. A lost answer is retried with the same id and body, never as a second order.
- A stray closing order can open the opposite position. So the stop is cancelled first, the position is read again, and only then is it closed, for exactly what is held.
- One failing coin, a dropped connection, a venue restart or a sleeping laptop never ends the loop. A second copy refuses to start.

## Run it

```sh
# Node 22.18 or later, nothing to install. The env file holds one line, CT_API_KEY=..., and is never committed.
RACE_COMMIT8=$(git rev-parse HEAD | cut -c1-8) node --env-file=petrel.env bot/petrel.mjs

# Emergency: close everything and cancel every order but the bind order. --resume lets the bot trade again.
RACE_COMMIT8=$(git rev-parse HEAD | cut -c1-8) node --env-file=petrel.env bot/flatten.mjs

npm test                          # exact checks of the score, the signal and the rounding
node sim/suite.mjs                # 132 simulated race weeks against a venue that misbehaves
node sim/backtest.mjs candles     # the same rules on the last 52 days of real prices
```

## How it was tested

`sim/` holds a stand-in for the venue with its own clock. It refuses, delays, loses answers, restarts, drops resting stops and, in its worst mode, ignores `position_effect` altogether. It also audits the bot: gross exposure, order size, stop cover, flipped positions, order tags, the daily limit, banking and a flat finish. The bot is killed at every step of an opening round and must recover.

`sim/backtest.mjs` runs the rules over 52 days of real candles, as overlapping race weeks on the eight listed coins:

| Banking score | reached 2.6 | reached 4 | reached 5 | above 0 | worst week |
|---|---|---|---|---|---|
| 5 | 31% | 31% | 26% | 35% | -30% |
| 5, random directions | 17% | 15% | 12% | 29% | -28% |
| 3.5, as before 28 December | 42% | 4% | 0% | 44% | -30% |

So the change gives up some good weeks for a chance at the scores the paid places are heading for. Most weeks still end below zero. The data holds only about seven independent weeks, and the rules were chosen after looking at much the same data, so expect less.

`main.ts` is the contest's sandbox entrypoint: it only copies `PREDICTED.json`, the signed receipt that ties this repository to the bot.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
