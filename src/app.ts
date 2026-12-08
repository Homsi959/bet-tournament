import 'reflect-metadata';
import { Logger, Module, NestApplicationOptions, OnApplicationShutdown } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Pool } from 'pg';
import { Tournament } from './application/tournament';
import { AppConfig } from './config';
import { Scoring } from './domain/scoring';
import { PostgresTournament } from './infrastructure/postgres';
import { RabbitConsumer } from './infrastructure/rabbit';
import { LeaderboardController } from './interfaces/leaderboard-controller';

@Module({})
class TournamentModule {}

class Shutdown implements OnApplicationShutdown {
  constructor(private readonly rabbit: RabbitConsumer, private readonly pool: Pool) {}

  async onApplicationShutdown(): Promise<void> {
    try {
      await this.rabbit.close();
    } finally {
      await this.pool.end();
    }
  }
}

export async function createApp(config: AppConfig, options?: NestApplicationOptions) {
  const log = new Logger('Tournament');
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.poolMax,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
  });
  pool.on('error', (error) => log.error('Lost a PostgreSQL connection.', error.stack));
  const repository = new PostgresTournament(pool);
  const tournament = new Tournament(new Scoring(config.rates), repository, repository);
  const consumer = new RabbitConsumer(config.rabbit, tournament, log);
  const shutdown = new Shutdown(consumer, pool);

  try {
    await pool.query('SELECT 1 FROM bets, player_scores LIMIT 0');
    const app = await NestFactory.create({
      module: TournamentModule,
      controllers: [LeaderboardController],
      providers: [{ provide: Tournament, useValue: tournament }, { provide: Shutdown, useValue: shutdown }],
    }, { ...options, abortOnError: false });
    await consumer.start();
    return app;
  } catch (error) {
    await shutdown.onApplicationShutdown();
    throw error;
  }
}
