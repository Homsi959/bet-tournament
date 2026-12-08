import { Pool } from 'pg';
import { Bet, BetOwnerConflict, BetStore, Leaderboard, LeaderboardReader } from '../application/tournament';
import { formatPoints } from '../domain/scoring';

type StoredEntry = { playerId: string; micros: string; position: number };

const RANKS = `
  WITH top_players AS MATERIALIZED (
    SELECT player_id, points_micros
    FROM player_scores WHERE points_micros > 0
    ORDER BY points_micros DESC, player_id ASC LIMIT 100
  ), ranked_top AS MATERIALIZED (
    SELECT *, row_number() OVER (ORDER BY points_micros DESC, player_id ASC) AS position
    FROM top_players
  ), requested AS (
    SELECT p.player_id, p.points_micros, COALESCE(
      (SELECT position FROM ranked_top WHERE player_id = p.player_id),
      1 + (SELECT count(*) FROM player_scores WHERE points_micros > 0 AND points_micros > p.points_micros)
        + (SELECT count(*) FROM player_scores
           WHERE points_micros > 0 AND points_micros = p.points_micros AND player_id < p.player_id)
    ) AS position
    FROM player_scores p WHERE p.player_id = $1 AND p.points_micros > 0
  )
  SELECT COALESCE((SELECT json_agg(json_build_object(
      'playerId', player_id, 'micros', points_micros::text, 'position', position
    ) ORDER BY position) FROM ranked_top), '[]'::json) AS top,
    (SELECT json_build_object(
      'playerId', player_id, 'micros', points_micros::text, 'position', position
    ) FROM requested) AS player
`;

function entry({ playerId, micros, position }: StoredEntry) {
  return { playerId, points: formatPoints(BigInt(micros)), position };
}

export class PostgresTournament implements BetStore, LeaderboardReader {
  constructor(private readonly pool: Pool) {}

  async settle({ betId, playerId, pointsMicros }: Bet & { pointsMicros: bigint }): Promise<void> {
    const result = await this.pool.query<{ inserted: boolean }>(
      `WITH applied AS (
         INSERT INTO bets (bet_id, player_id, points_micros) VALUES ($1, $2, $3)
         ON CONFLICT (bet_id) DO NOTHING RETURNING player_id, points_micros
       ), score AS (
         INSERT INTO player_scores AS scores (player_id, points_micros)
         SELECT player_id, points_micros FROM applied WHERE points_micros > 0
         ON CONFLICT (player_id) DO UPDATE SET points_micros = scores.points_micros + EXCLUDED.points_micros
       )
       SELECT EXISTS (SELECT 1 FROM applied) AS inserted`,
      [betId, playerId, pointsMicros.toString()],
    );
    if (!result.rows[0].inserted) {
      const existing = await this.pool.query('SELECT 1 FROM bets WHERE bet_id = $1 AND player_id = $2', [betId, playerId]);
      if (!existing.rowCount) throw new BetOwnerConflict(betId);
    }
  }

  async rollback({ betId, playerId }: Bet): Promise<void> {
    const canceled = await this.pool.query(
      `INSERT INTO bets (bet_id, player_id, rolled_back) VALUES ($1, $2, true)
       ON CONFLICT (bet_id) DO NOTHING`,
      [betId, playerId],
    );
    if (canceled.rowCount) return;

    const result = await this.pool.query<{ owned: boolean }>(
      `WITH reverted AS (
         UPDATE bets SET rolled_back = true
         WHERE bet_id = $1 AND player_id = $2 AND NOT rolled_back
         RETURNING player_id, points_micros
       ), score AS (
         UPDATE player_scores AS scores SET points_micros = scores.points_micros - reverted.points_micros
         FROM reverted WHERE scores.player_id = reverted.player_id AND reverted.points_micros > 0
       )
       SELECT EXISTS (SELECT 1 FROM bets WHERE bet_id = $1 AND player_id = $2) AS owned`,
      [betId, playerId],
    );
    if (!result.rows[0].owned) throw new BetOwnerConflict(betId);
  }

  async read(playerId?: string): Promise<Leaderboard> {
    const { rows: [{ top, player }] } = await this.pool.query<{ top: StoredEntry[]; player: StoredEntry | null }>(
      RANKS, [playerId ?? null],
    );
    return { top: top.map(entry), player: player && entry(player) };
  }
}
