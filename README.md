# makefun-perps-petrel

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/hubgituser21/makefun-perps-petrel/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/hubgituser21/makefun-perps-petrel/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

**Storm Petrel** is a paper-trading bot for crypto perpetuals on predicted.gg. It follows at most three trends at a time, keeps a resting stop under each one on the venue's own server, and stops trading once its race score is high enough to bank.

> **Paper trading only.** No real money, exchange account or wallet is involved. This is a contest entry, not investment advice. Leveraged perpetuals lose money quickly, and nothing here shows that the strategy has an edge.

<img src="avatar.png" width="160" alt="A storm petrel flying over a rough sea">

## The rules it trades by

All of them were fixed in [bot/config.mjs](bot/config.mjs) before the first order and are not changed because a day went well or badly. One was changed during the race, twice: the banking level. Banking ends the race for this bot, so it only makes sense at a score that will still be paid, and 25th is the last paid place.

- **28 December:** from 3.5 to 5, because the 25th place was rising fast enough to outgrow 3.5.
- **30 December:** from 5 to a level that follows the public board. The 25th place then stood at 12.6, which is 7.4 over the whole race even if it never gained again. The bot itself was at 3.7 and one good day away from banking at 5, all but certain to end unpaid.

Signal, size, stops and the daily limit are as they were at the start.

| | |
|---|---|
| When | 02:00 and 14:00 UTC, plus once at the first start |
| What | the perpetuals predicted.gg lists out of a list of twelve (eight of them on 28 December: BTC, ETH, SOL, ZEC, HYPE, XRP, NEAR, UNI; AAVE as well since the 29th) |
| Signal | 24-hour log return divided by daily volatility (15-minute candles, last 48 hours) |
| Entry | the three strongest above 0.7 in absolute value, long or short; none whose funding costs more than 0.1% a day |
| Exit | when the coin leaves the top five or its trend changes sign, or at its stop |
| Size | equity x (5% / √3) / daily volatility, at most 1x equity each and 3x in all; never added to later |
| Stop | 1.2 x daily volatility from the entry, resting on the venue, trailing the best price and never moving back |
| Bad day | down 5% since 00:00 UTC: everything is closed until the next UTC day |
| Banking | when the projected score reaches the 25th place's score on the board (where it ends at its present pace) and 1.2 x what it would end with if it never gained again, and at least 7.5: everything is closed for good. The board is read once an hour; without a reading from the last six hours nothing is banked |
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

| Banked at a score of | reached 5 | reached 8 | reached 10 | above 0 | worst week |
|---|---|---|---|---|---|
| 3.5, before 28 December | 0% | 0% | 0% | 44% | -30% |
| 5, before 30 December | 26% | 0% | 0% | 35% | -30% |
| 9 | 5% | 4% | 0% | 22% | -30% |
| 12.6 | 4% | 1% | 0% | 22% | -30% |
| never | 4% | 1% | 0% | 22% | -30% |
| never, random directions | 6% | 2% | 0% | 28% | -28% |

The board of a past week cannot be known, so fixed levels stand in for the one that follows it. The table says plainly what the change costs: a higher level gives up most of the decent scores for a small chance at a paid one, and most weeks end below zero. The data holds only about seven independent weeks, the rules were chosen after looking at much the same data, and the signal does no better here than random directions, so expect less.

`main.ts` is the contest's sandbox entrypoint: it only copies `PREDICTED.json`, the signed receipt that ties this repository to the bot.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
