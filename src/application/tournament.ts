import { Scoring } from '../domain/scoring';

export type Bet = { betId: string; playerId: string };

export type BetEvent =
  | ({ kind: 'settled'; currency: string; winMicros: bigint } & Bet)
  | ({ kind: 'rollback' } & Bet);

export class BetOwnerConflict extends Error {
  constructor(betId: string) {
    super(`Bet ${betId} already has another player.`);
  }
}

export interface BetStore {
  settle(bet: Bet & { pointsMicros: bigint }): Promise<void>;
  rollback(bet: Bet): Promise<void>;
}

export type LeaderboardEntry = { playerId: string; points: string; position: number };
export type Leaderboard = { top: LeaderboardEntry[]; player: LeaderboardEntry | null };

export interface LeaderboardReader {
  read(playerId?: string): Promise<Leaderboard>;
}

export class Tournament {
  constructor(
    private readonly scoring: Scoring,
    private readonly bets: BetStore,
    private readonly leaderboard: LeaderboardReader,
  ) {}

  async apply(event: BetEvent): Promise<void> {
    const bet = { betId: event.betId, playerId: event.playerId };
    if (event.kind === 'rollback') {
      await this.bets.rollback(bet);
      return;
    }
    const pointsMicros = this.scoring.pointsFor(event.currency, event.winMicros);
    await this.bets.settle({ ...bet, pointsMicros });
  }

  getLeaderboard(playerId?: string): Promise<Leaderboard> {
    return this.leaderboard.read(playerId);
  }
}
