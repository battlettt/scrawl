-- One row per board, created on its first stored edit.
CREATE TABLE boards (
  id          TEXT PRIMARY KEY,
  created_at  INTEGER NOT NULL,
  op_count    INTEGER NOT NULL DEFAULT 0,
  bytes       INTEGER NOT NULL DEFAULT 0
);

-- The append-only op log. (board, client, seq) is unique, so a resent op can
-- never be stored twice even if the in-memory checks were wrong.
CREATE TABLE ops (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  board   TEXT NOT NULL REFERENCES boards(id),
  client  TEXT NOT NULL,
  seq     INTEGER NOT NULL,
  body    TEXT NOT NULL,
  UNIQUE (board, client, seq)
);
CREATE INDEX ops_board ON ops(board, id);
