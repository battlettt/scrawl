// The real server process, a real SQLite file, real WebSockets.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import WebSocket from 'ws';
import type { ServerMsg } from '../src/shared/protocol.ts';
import { Replica } from '../src/shared/replica.ts';
import { migrate, openDb, SqliteStore } from '../src/server/db.ts';

describe('SQLite store', () => {
  test('migrations run once, in order', () => {
    const db = openDb(':memory:');
    expect(migrate(db)).toEqual([]); // already applied by openDb
    const names = db.prepare('SELECT name FROM schema_migrations ORDER BY name').all().map((r) => r.name);
    expect(names).toEqual(['0001_init.sql', '0002_last_active.sql']);
  });

  test('survives a restart: versions and catch-up come back from disk', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'scrawl-')), 'a.db');
    const s1 = new SqliteStore(openDb(file));
    const op = { k: 'set', sh: 'aaaaaa:1', f: { type: 'rect' }, c: 'aaaaaa', s: 1, l: 1 } as const;
    s1.append('boardboard', [op], [50]);
    s1.close();
    const s2 = new SqliteStore(openDb(file));
    expect(s2.versions('boardboard')).toEqual({ aaaaaa: 1 });
    expect(s2.usage('boardboard')).toEqual({ ops: 1, bytes: 50 });
    expect(s2.missing('boardboard', {})).toEqual([op]);
    expect(() => s2.append('boardboard', [op], [50])).toThrow(/UNIQUE/);
  });
});

describe('server over real sockets', () => {
  let proc: ChildProcess;
  const port = 18000 + Math.floor(Math.random() * 1000);
  const url = `ws://127.0.0.1:${port}/ws`;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scrawl-'));
    proc = spawn(process.execPath, ['src/server/index.ts'], {
      env: { ...process.env, PORT: String(port), DB_PATH: join(dir, 's.db') },
      stdio: 'pipe',
    });
    await new Promise<void>((resolve, reject) => {
      proc.stdout!.on('data', (d) => String(d).includes('listening') && resolve());
      proc.on('exit', (code) => reject(new Error(`server exited ${code}`)));
    });
  });
  afterAll(() => {
    proc.kill('SIGTERM');
  });

  const join_ = (rep: Replica, board: string) =>
    new Promise<{ ws: WebSocket; inbox: ServerMsg[] }>((resolve) => {
      const ws = new WebSocket(url);
      const inbox: ServerMsg[] = [];
      ws.on('open', () => ws.send(JSON.stringify(rep.hello(board))));
      ws.on('message', (d) => {
        const msg = JSON.parse(String(d)) as ServerMsg;
        inbox.push(msg);
        for (const out of rep.receive(msg)) ws.send(JSON.stringify(out));
        if (msg.t === 'welcome') resolve({ ws, inbox });
      });
    });
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(cond()).toBe(true);
  };

  test('two clients edit, one drops off, edits offline, reconnects, both converge', async () => {
    const board = 'sockettest1';
    const a = new Replica('alice1');
    const b = new Replica('bobby1');
    const ca = await join_(a, board);
    const cb = await join_(b, board);

    const sh = a.nextShapeId();
    ca.ws.send(JSON.stringify({ t: 'ops', ops: [a.local({ k: 'set', sh, f: { type: 'note', x: 1, y: 1 } })] }));
    await until(() => b.doc.visibleShapes().length === 1);

    cb.ws.close(); // Bob's Wi-Fi drops
    b.local({ k: 'ins', sh, after: null, t: 'from bob, offline' });
    const end = a.doc.text(a.doc.shapes.get(sh)!).ids.at(-1) ?? null;
    ca.ws.send(JSON.stringify({ t: 'ops', ops: [a.local({ k: 'ins', sh, after: end, t: 'alice live ' })] }));
    await until(() => a.ack === 2);

    await join_(b, board); // reconnect: welcome brings Alice's edit, Bob resends his
    await until(() => a.doc.snapshot() === b.doc.snapshot() && b.pendingCount() === 0);
    expect(a.doc.text(a.doc.shapes.get(sh)!).str).toContain('from bob, offline');
    ca.ws.close();
  });

  test('rejects oversized frames and garbage without crashing', async () => {
    const ws = new WebSocket(url);
    await new Promise((r) => ws.on('open', r));
    const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
    ws.send('x'.repeat(300 * 1024));
    expect(await closed).toBe(1009); // message too big
    const ws2 = new WebSocket(url);
    const reply = new Promise<string>((r) => ws2.on('message', (d) => r(String(d))));
    ws2.on('open', () => ws2.send('{"t":"ops","ops":"nope"}'));
    expect(JSON.parse(await reply)).toMatchObject({ t: 'error', code: 'bad_request' });
    ws2.close();
  });
});
