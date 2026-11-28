// SQLite storage, using Node's built-in driver (node:sqlite), plus a tiny
// migration runner: numbered .sql files in ./migrations run once each, in
// order, inside a transaction, and are recorded in schema_migrations.

import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Op } from '../shared/crdt.ts';
import type { VersionVector } from '../shared/protocol.ts';
import type { OpStore } from './hub.ts';

const MIGRATIONS = new URL('./migrations/', import.meta.url);

export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
  migrate(db);
  return db;
}

export function migrate(db: DatabaseSync): string[] {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const done = new Set(db.prepare('SELECT name FROM schema_migrations').all().map((r) => r.name as string));
  const files = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
  const applied: string[] = [];
  for (const f of files) {
    if (done.has(f)) continue;
    db.exec('BEGIN');
    try {
      db.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, Date.now());
      db.exec('COMMIT');
      applied.push(f);
    } catch (e) {
      db.exec('ROLLBACK');
      throw new Error(`migration ${f} failed: ${(e as Error).message}`);
    }
  }
  return applied;
}

/**
 * OpStore backed by SQLite. Version vectors and usage are cached in memory per
 * board (loaded on first touch), so the hot path is one INSERT per op.
 */
export class SqliteStore implements OpStore {
  private readonly db: DatabaseSync;
  private readonly cache = new Map<string, { vv: VersionVector; ops: number; bytes: number; exists: boolean }>();
  private readonly q;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.q = {
      board: db.prepare('SELECT op_count, bytes FROM boards WHERE id = ?'),
      vv: db.prepare('SELECT client, MAX(seq) AS s FROM ops WHERE board = ? GROUP BY client'),
      newBoard: db.prepare('INSERT INTO boards (id, created_at, last_active) VALUES (?, ?, ?) ON CONFLICT DO NOTHING'),
      insert: db.prepare('INSERT INTO ops (board, client, seq, body) VALUES (?, ?, ?, ?)'),
      bump: db.prepare('UPDATE boards SET op_count = op_count + ?, bytes = bytes + ?, last_active = ? WHERE id = ?'),
      clientOps: db.prepare('SELECT id, body FROM ops WHERE board = ? AND client = ? AND seq > ? ORDER BY id'),
    };
  }

  private load(board: string) {
    let c = this.cache.get(board);
    if (!c) {
      const row = this.q.board.get(board) as { op_count: number; bytes: number } | undefined;
      const vv: VersionVector = {};
      if (row) for (const r of this.q.vv.all(board) as { client: string; s: number }[]) vv[r.client] = r.s;
      c = { vv, ops: row?.op_count ?? 0, bytes: row?.bytes ?? 0, exists: !!row };
      this.cache.set(board, c);
    }
    return c;
  }

  versions(board: string) {
    return this.load(board).vv;
  }

  exists(board: string) {
    return this.load(board).exists;
  }

  usage(board: string) {
    const c = this.load(board);
    return { ops: c.ops, bytes: c.bytes };
  }

  append(board: string, ops: Op[], bytes: number[]) {
    const c = this.load(board);
    const now = Date.now();
    const total = bytes.reduce((a, b) => a + b, 0);
    this.db.exec('BEGIN');
    try {
      this.q.newBoard.run(board, now, now);
      for (const op of ops) this.q.insert.run(board, op.c, op.s, JSON.stringify(op));
      this.q.bump.run(ops.length, total, now, board);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      this.cache.delete(board); // re-read the truth next time
      throw e;
    }
    c.exists = true;
    c.ops += ops.length;
    c.bytes += total;
    for (const op of ops) c.vv[op.c] = op.s;
  }

  missing(board: string, vv: VersionVector): Op[] {
    const rows: { id: number; body: string }[] = [];
    for (const client of Object.keys(this.load(board).vv)) {
      rows.push(...(this.q.clientOps.all(board, client, vv[client] ?? 0) as { id: number; body: string }[]));
    }
    // global storage order keeps causality: you never get an edit before the thing it edits
    rows.sort((a, b) => a.id - b.id);
    return rows.map((r) => JSON.parse(r.body) as Op);
  }

  close() {
    this.db.close();
  }
}
