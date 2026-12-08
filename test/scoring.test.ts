import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config';
import { formatPoints, InvalidBetEvent, Scoring } from '../src/domain/scoring';
import { BET_ROLLBACK, BET_SETTLED, decodeBetMessage } from '../src/interfaces/bet-message';

const env = { DATABASE_URL: 'postgres://localhost/test', AMQP_URL: 'amqp://localhost' };
const bet = { betId: 'bet-1', playerId: 'p-1', currency: 'EUR', stake: 5, winAmount: 12.25, settledAt: '2026-12-08T10:00:00Z' };
const payload = (overrides = {}) => Buffer.from(JSON.stringify({ ...bet, ...overrides }));

test('changes wins to USD and rounds the points', () => {
  const scoring = new Scoring(loadConfig({ ...env, USD_RATES: '{"EUR":1.10,"XTS":"0.0000005"}' }).rates);
  assert.equal(formatPoints(scoring.pointsFor('EUR', 12_250_000n)), '13.475000');
  assert.equal(formatPoints(scoring.pointsFor('USD', 123_456n)), '0.123456');
  assert.equal(scoring.pointsFor('EUR', 0n), 0n);
  assert.equal(scoring.pointsFor('XTS', 1_000_000n), 1n);
  assert.equal(scoring.pointsFor('XTS', 999_999n), 0n);
  assert.throws(() => scoring.pointsFor('JPY', 1_000_000n), InvalidBetEvent);
});

test('reads money from JSON numbers and strings', () => {
  const encoded = Buffer.from(payload().toString().replace('12.25', '999999999999.999999'));
  const expected = { betId: 'bet-1', playerId: 'p-1', currency: 'EUR', kind: 'settled', winMicros: 999_999_999_999_999_999n };
  assert.deepEqual(decodeBetMessage(BET_SETTLED, encoded), expected);
  assert.deepEqual(decodeBetMessage(BET_SETTLED, payload({ winAmount: '999999999999.999999' })), expected);
  assert.deepEqual(decodeBetMessage(BET_ROLLBACK, payload()), { betId: 'bet-1', playerId: 'p-1', kind: 'rollback' });
});

test('says no to bad events and big messages', () => {
  for (const body of [Buffer.from('['), Buffer.alloc(8193), Buffer.from([255]), Buffer.from('null'), Buffer.from('[]')]) {
    assert.throws(() => decodeBetMessage(BET_SETTLED, body), InvalidBetEvent);
  }
  for (const overrides of [
    { betId: 1 }, { playerId: 'a b' }, { playerId: 'a\n' }, { currency: 'usd' }, { stake: -1 }, { winAmount: 0.0000001 },
    { winAmount: '1000000000000' }, { winAmount: true }, { stake: null }, { settledAt: '' },
    { settledAt: '2026-02-29T12:00:00Z' }, { settledAt: '2026-12-08T24:00:00Z' },
  ]) {
    assert.throws(() => decodeBetMessage(BET_SETTLED, payload(overrides)), InvalidBetEvent);
  }
  assert.doesNotThrow(() => decodeBetMessage(BET_SETTLED, payload({ settledAt: '2024-02-29T23:59:59.123+05:00' })));
  assert.throws(() => decodeBetMessage('bet.unknown', payload()), InvalidBetEvent);
});

test('stops when rates or settings are wrong', () => {
  for (const USD_RATES of ['[]', '{', '{"USD":"1.01"}', '{"EUR":0}', '{"EUR":-2}', '{"euro":"1"}', '{"EUR":true}']) {
    assert.throws(() => loadConfig({ ...env, USD_RATES }), /USD_RATES/);
  }
  assert.throws(() => loadConfig({ ...env, PG_POOL_MAX: '0' }), /PG_POOL_MAX/);
  assert.throws(() => loadConfig({ ...env, AMQP_NAMESPACE: 'Invalid!' }), /AMQP_NAMESPACE/);
  assert.throws(() => loadConfig({ AMQP_URL: env.AMQP_URL }), /DATABASE_URL/);
});
