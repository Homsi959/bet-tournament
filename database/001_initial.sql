CREATE TABLE IF NOT EXISTS bets (
    bet_id text COLLATE "C" PRIMARY KEY,
    player_id text COLLATE "C" NOT NULL,
    points_micros numeric(38, 0) NOT NULL DEFAULT 0 CHECK (points_micros >= 0),
    rolled_back boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS player_scores (
    player_id text COLLATE "C" PRIMARY KEY,
    points_micros numeric(38, 0) NOT NULL CHECK (points_micros >= 0)
);

CREATE INDEX IF NOT EXISTS player_scores_rank_idx
    ON player_scores (points_micros DESC, player_id ASC)
    WHERE points_micros > 0;
