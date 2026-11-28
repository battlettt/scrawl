-- Track when a board was last written so idle boards can be pruned.
ALTER TABLE boards ADD COLUMN last_active INTEGER NOT NULL DEFAULT 0;
UPDATE boards SET last_active = created_at;
