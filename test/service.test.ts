import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ChannelModel, connect } from 'amqplib';
import { Pool } from 'pg';
import { createApp } from '../src/app';
import { Leaderboard } from '../src/application/tournament';
import { loadConfig } from '../src/config';
import { migrate } from '../src/infrastructure/migration';
import { PostgresTournament } from '../src/infrastructure/postgres';
import { declareTopology } from '../src/infrastructure/rabbit';
import { BET_ROLLBACK, BET_SETTLED } from '../src/interfaces/bet-message';

const initialBet = {
  betId: 'settled-bet', playerId: 'winner', currency: 'EUR', stake: '10',
  winAmount: '12.50', settledAt: '2026-12-08T10:00:00Z',
};

async function waitUntil<T>(read: () => Promise<T>, matches: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 8_000;
  let value = await read();
  while (!matches(value) && Date.now() < deadline) {
    await delay(25);
    value = await read();
  }
  assert.ok(matches(value), `Waited too long. Last value: ${JSON.stringify(value)}`);
  return value;
}

test('NestJS service with PostgreSQL and RabbitMQ', { timeout: 45_000 }, async (t) => {
  const runId = randomUUID().replaceAll('-', '');
  const schema = `test_${runId}`;
  const config = loadConfig({ ...process.env, AMQP_NAMESPACE: `verify-${runId}`, USD_RATES: '{"EUR":"1.10"}' });
  const admin = new Pool({ connectionString: config.databaseUrl, connectionTimeoutMillis: 5_000 });
  const url = new URL(config.databaseUrl);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  config.databaseUrl = url.toString();
  const pool = new Pool({ connectionString: config.databaseUrl, max: 20 });
  let schemaCreated = false;
  let connection: ChannelModel | undefined;
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  let names: Awaited<ReturnType<typeof declareTopology>> | undefined;
  t.after(async () => {
    const results = await Promise.allSettled([
      (async () => {
        try {
          await app?.close();
        } finally {
          if (connection) {
            try {
              if (names) {
                const cleanup = await connection.createChannel();
                cleanup.on('error', () => undefined);
                await cleanup.deleteQueue(names.queue);
                await cleanup.deleteQueue(names.deadQueue);
                await cleanup.deleteExchange(names.exchange);
                await cleanup.deleteExchange(names.deadExchange);
              }
            } finally {
              await connection.close();
            }
          }
        }
      })(),
      (async () => {
        try {
          await pool.end();
        } finally {
          try {
            if (schemaCreated) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
          } finally {
            await admin.end();
          }
        }
      })(),
    ]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  schemaCreated = true;
  await Promise.all([migrate(pool), migrate(pool)]);
  app = await createApp(config, { logger: false });
  await app.listen(0, '127.0.0.1');
  const address = await app.getUrl();
  connection = await connect(config.rabbit.url, { timeout: 5_000 });
  connection.on('error', () => undefined);
  const channel = await connection.createConfirmChannel();
  channel.on('error', () => undefined);
  const topology = names = await declareTopology(channel, config.rabbit.namespace);

  const send = async (key: string, value: string | Record<string, unknown>) => {
    const body = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
    channel.publish(topology.exchange, key, body, { persistent: true, mandatory: true, contentType: 'application/json' });
    await channel.waitForConfirms();
  };
  const get = (playerId?: string) => fetch(`${address}/leaderboard`, {
    headers: playerId === undefined ? undefined : { 'X-Player-Id': playerId },
    signal: AbortSignal.timeout(7_000),
  });
  const leaderboard = async (playerId?: string): Promise<Leaderboard> => {
    const response = await get(playerId);
    assert.equal(response.status, 200);
    return await response.json() as Leaderboard;
  };

  await t.test('checks the header, adds points, and takes them back', async () => {
    assert.deepEqual(await leaderboard('absent'), { top: [], player: null });
    const badHeader = await get('invalid id');
    assert.equal(badHeader.status, 400);
    await badHeader.arrayBuffer();

    await Promise.all(Array.from({ length: 20 }, () => send(BET_SETTLED, initialBet)));
    await waitUntil(() => leaderboard('winner'), (board) => board.player?.points === '13.750000');
    assert.deepEqual(await leaderboard('winner'), {
      top: [{ playerId: 'winner', points: '13.750000', position: 1 }],
      player: { playerId: 'winner', points: '13.750000', position: 1 },
    });
    assert.equal((await leaderboard()).player, null);

    const rollback = { ...initialBet, currency: 'JPY', winAmount: '1' };
    await Promise.all([send(BET_ROLLBACK, rollback), send(BET_ROLLBACK, rollback), send(BET_SETTLED, initialBet)]);
    await waitUntil(() => leaderboard('winner'), (board) => board.top.length === 0);
    const { rows } = await pool.query('SELECT points_micros::text, rolled_back FROM bets WHERE bet_id = $1', [initialBet.betId]);
    assert.deepEqual(rows, [{ points_micros: '13750000', rolled_back: true }]);
  });

  await t.test('sends bad events and bets for the wrong player to the error queue', async () => {
    const returned: string[] = [];
    channel.on('return', (message) => returned.push(message.content.toString()));
    await send(BET_SETTLED, '{not json');
    await send(BET_SETTLED, { ...initialBet, currency: 'JPY', betId: 'unknown-rate' });
    await send(BET_ROLLBACK, { ...initialBet, playerId: 'other-owner' });
    const bodies = [];
    for (let i = 0; i < 3; i++) {
      const message = await waitUntil(() => channel.get(topology.deadQueue, { noAck: true }), Boolean);
      assert.ok(message);
      assert.equal(message.properties.headers?.['x-first-death-reason'], 'rejected');
      bodies.push(message.content.toString());
    }
    assert.deepEqual(returned, []);
    assert.ok(bodies.includes('{not json'));
    assert.ok(bodies.some((body) => body.includes('unknown-rate')));
    assert.ok(bodies.some((body) => body.includes('other-owner')));
    assert.deepEqual(await leaderboard(), { top: [], player: null });
  });

  await t.test('tries again after a database error and adds points once', async () => {
    await pool.query(`
      CREATE SEQUENCE transient_attempts;
      CREATE FUNCTION fail_first_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.bet_id = 'transient-bet' AND nextval('transient_attempts') = 1 THEN
          RAISE EXCEPTION 'Test error on the first try' USING ERRCODE = '40001';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER transient_failure BEFORE INSERT ON bets
      FOR EACH ROW EXECUTE FUNCTION fail_first_attempt();
    `);
    await send(BET_SETTLED, { ...initialBet, betId: 'transient-bet', playerId: 'retried' });
    await waitUntil(() => leaderboard('retried'), (board) => board.player?.points === '13.750000');
    assert.equal((await pool.query('SELECT last_value FROM transient_attempts')).rows[0].last_value, '2');
    assert.equal(await channel.get(topology.deadQueue, { noAck: true }), false);
  });

  await t.test('reads events again after RabbitMQ stops the consumer', async () => {
    await channel.deleteQueue(topology.queue);
    await waitUntil(async () => {
      const check = await connection!.createChannel();
      check.on('error', () => undefined);
      try {
        return (await check.checkQueue(topology.queue)).consumerCount;
      } catch (error) {
        if ((error as { code?: number }).code === 404) return 0;
        throw error;
      } finally {
        await check.close().catch(() => undefined);
      }
    }, (count) => count === 1);
    await send(BET_SETTLED, { ...initialBet, betId: 'after-reconnect', playerId: 'reconnected' });
    await waitUntil(() => leaderboard('reconnected'), (board) => board.player?.points === '13.750000');
  });

  await t.test('keeps the right score when many events come at once', async () => {
    const db = new PostgresTournament(pool);
    const playerId = 'concurrent-player';
    const bets = Array.from({ length: 100 }, (_, i) => ({ betId: `parallel-${i}`, playerId, pointsMicros: 1_000_000n }));
    const early = { betId: 'cancel-before-settle', playerId, pointsMicros: 1_000_000n };
    await db.rollback(early);
    await db.settle(early);
    const zero = { betId: 'zero', playerId: 'no-points', pointsMicros: 0n };
    await db.settle(zero);
    await db.rollback(zero);
    await Promise.all(bets.flatMap((bet, i) => i % 2 ?
      [db.settle(bet), db.rollback(bet), db.settle(bet), db.rollback(bet)] : [db.settle(bet), db.settle(bet)],
    ));
    assert.equal((await leaderboard(playerId)).player?.points, '50.000000');
    assert.equal((await leaderboard(zero.playerId)).player, null);
    const { rows } = await pool.query(`SELECT count(*)::int AS bets, sum(points_micros)::text AS micros
      FROM bets WHERE player_id = $1 AND NOT rolled_back`, [playerId]);
    assert.deepEqual(rows, [{ bets: 50, micros: '50000000' }]);
  });

  await t.test('shows the top 100 and ranks below it', async () => {
    await pool.query(`INSERT INTO player_scores
      SELECT 'rank-' || lpad(i::text, 3, '0'), 100000000 FROM generate_series(1, 101) AS i`);
    const board = await leaderboard('rank-101');
    assert.equal(board.top.length, 100);
    assert.deepEqual(board.top.map((entry) => entry.playerId), Array.from({ length: 100 }, (_, i) =>
      `rank-${String(i + 1).padStart(3, '0')}`,
    ));
    assert.deepEqual(board.player, { playerId: 'rank-101', points: '100.000000', position: 101 });
    assert.equal((await leaderboard('concurrent-player')).player?.position, 102);
    assert.equal((await leaderboard('rank-100')).player?.position, 100);
    assert.equal((await leaderboard('unknown')).player, null);
  });

  await t.test('sends HTTP 503 when it cannot read the scores', async () => {
    await pool.query('ALTER TABLE player_scores RENAME TO unavailable_scores');
    try {
      const response = await get();
      assert.equal(response.status, 503);
      assert.equal((await response.json() as { message: string }).message, 'The leaderboard is down. Try again later.');
    } finally {
      await pool.query('ALTER TABLE unavailable_scores RENAME TO player_scores');
    }
  });
});
