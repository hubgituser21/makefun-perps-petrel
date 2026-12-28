// Small exact checks of the pure parts. Run with: node --test sim/unit.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RACE, RULES } from '../bot/config.mjs';
import { Engine } from '../bot/engine.mjs';
import { mppm, projectedScore, raceDays, splitsBegun } from '../bot/score.mjs';
import { choose, floorTo, lastSlot, nextSlot, priceText, rankCoins, trailingStop, trendOf, weightOf } from '../bot/signal.mjs';

test('the race has eight splits, the first and last partial', () => {
  const days = raceDays();
  assert.equal(days.length, 8);
  assert.equal(days[0].day, '2026-12-26');
  assert.ok(Math.abs(days[0].share - 12 / 1440) < 1e-9);
  assert.equal(days[7].day, '2027-01-02');
  assert.ok(Math.abs(days[7].share - 1428 / 1440) < 1e-9);
  assert.equal(splitsBegun(Date.parse('2027-01-01T00:00:01Z')), 7);
});

test('MPPM matches the live board: 0% then +4.709264% over two splits reads 7.53', () => {
  assert.ok(Math.abs(mppm([{ r: 0, rf: 0 }, { r: 0.04709264, rf: 0 }]) - 7.53) < 0.01);
  assert.equal(mppm([{ r: -1, rf: 0 }]), -100);
});

test('a projected score counts the days to come as flat', () => {
  const alone = projectedScore({}, '2026-12-27', 0.05);
  const direct = mppm(raceDays().map(({ day, share }) => ({ r: day === '2026-12-27' ? 0.05 : 0, rf: 0.00011726 * share })));
  assert.ok(Math.abs(alone - direct) < 1e-9);
  assert.ok(projectedScore({}, '2026-12-27', 0) < 0);
});

test('prices are multiples of the step with at most five significant figures', () => {
  assert.equal(priceText(49531.27, '0.1'), '49531');
  assert.equal(priceText(1586.6789, '0.01'), '1586.7');
  assert.equal(priceText(60.23456, '0.0001'), '60.235');
  assert.equal(priceText(811.0561, '0.0001'), '811.06');
  assert.equal(priceText(0.8059123, '0.000001'), '0.80591');
  assert.equal(priceText(2.243817, '0.00001'), '2.2438');
  assert.equal(priceText(123456.7, '0.1'), '123457');
  assert.equal(priceText(99999.6, '0.1'), '100000');
});

test('quantities are cut down, never up', () => {
  assert.equal(floorTo(1.23456789, '0.00001'), '1.23456');
  assert.equal(floorTo(29.999, '1'), '29');
  assert.equal(floorTo(0.3, '0.1'), '0.3');
});

test('decision slots', () => {
  const at = Date.parse('2026-12-28T01:59:59Z');
  assert.equal(new Date(lastSlot(at)).toISOString(), '2026-12-27T14:00:00.000Z');
  assert.equal(new Date(nextSlot(at)).toISOString(), '2026-12-28T02:00:00.000Z');
  assert.equal(new Date(lastSlot(at + 1000)).toISOString(), '2026-12-28T02:00:00.000Z');
  assert.ok(nextSlot(RACE.flattenAt) > RACE.closes);
});

test('ranking, funding filter and the choice of coins', () => {
  const coin = (score, fundingHourly = 0) => ({ score, dailyVol: 0.04, fundingHourly });
  const ranked = rankCoins({ A: coin(2), B: coin(-1.5), C: coin(1), D: coin(0.6), E: coin(3, 0.0001), F: coin(-0.5), G: coin(0.4) });
  assert.deepEqual(ranked.map((x) => x.coin), ['A', 'B', 'C', 'D', 'F', 'G']); // E pays 0.24% a day
  assert.deepEqual(choose(ranked, {}).open.map((x) => x.coin), ['A', 'B', 'C']);
  // D is fourth with the same sign: kept. F turned, G fell to sixth: closed. Two places are left.
  const plan = choose(ranked, { D: 1, F: 1, G: 1 });
  assert.deepEqual([plan.keep, plan.close, plan.open.map((x) => x.coin)], [['D'], ['F', 'G'], ['A', 'B']]);
  assert.deepEqual(choose(ranked, { E: 1 }, ['E']).keep, ['E']); // no data: not a reason to sell
  assert.deepEqual(choose(rankCoins({ A: coin(0.69) }), {}).open, []);
});

test('size and stops', () => {
  assert.equal(weightOf(0.01), 1);
  assert.ok(Math.abs(weightOf(0.05) - 1 / Math.sqrt(3)) < 1e-12);
  assert.equal(trailingStop(1, 100, 0.05), 95);
  assert.equal(trailingStop(1, 100, 0.05, 97), 97); // never back
  assert.equal(trailingStop(-1, 100, 0.05, 104), 104);
  assert.ok(RULES.maxSliceWeight < 0.25 && RULES.grossTrimAt < RULES.grossCeiling);
});

test('banking level: 5 until the board is read, then 1.2 x the pace of the 25th place, at least 3.5', () => {
  const level = (iso, score) => Engine.prototype.bankLevel.call({ state: { board: score === null ? null : { score } } }, Date.parse(iso));
  assert.equal(level('2026-12-29T12:00:00Z', null), 5);
  assert.equal(level('2026-12-31T23:59:59Z', 9), 5); // the board does not count before 1 January
  assert.equal(level('2027-01-01T00:00:01Z', null), 5); // not read yet
  assert.equal(level('2027-01-01T00:00:01Z', 2), 3.5);
  assert.ok(Math.abs(level('2027-01-01T00:00:01Z', 6) - 1.2 * 6 * (7 / 8)) < 1e-9);
  assert.ok(Math.abs(level('2027-01-02T00:00:01Z', 6) - 1.2 * 6) < 1e-9);
});

test('trend score', () => {
  const now = Date.parse('2026-12-28T02:00:00Z');
  const bars = Array.from({ length: 196 }, (_, i) => {
    const t = now - (196 - i) * 900_000;
    const c = 100 * Math.exp(i % 2 ? 0.001 : -0.001);
    return { t, o: c, c };
  });
  const x = trendOf(bars, 105, now);
  assert.ok(Math.abs(x.dailyVol - 0.002 * Math.sqrt(96)) < 0.0005);
  assert.ok(x.score > 2 && x.score < 3);
  assert.equal(trendOf(bars.slice(0, 100), 105, now), null);
  assert.equal(trendOf(bars, 105, now + 3 * 3600_000), null); // too old
});
