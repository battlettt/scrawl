import { describe, expect, test } from 'vitest';
import type { Op } from '../src/shared/crdt.ts';
import { LIMITS, type ServerMsg } from '../src/shared/protocol.ts';
import { Hub, MemoryStore, type Conn } from '../src/server/hub.ts';
import { parseClientMsg, validateOp } from '../src/shared/validate.ts';

const BOARD = 'testboard1';
let clock = 0;
const mkConn = (hub: Hub, id: number, ip = '1.1.1.1') => {
  const inbox: ServerMsg[] = [];
  const conn: Conn = { id, ip, send: (m) => inbox.push(m) };
  hub.open(conn);
  return { conn, inbox };
};
const rect = (c: string, s: number, l = s): Op => ({ k: 'set', sh: `${c}:${s}`, f: { type: 'rect', x: 1, y: 2 }, c, s, l });

describe('hub', () => {
  test('forwards edits to others, acks the sender, and catches up a late joiner', () => {
    const hub = new Hub(new MemoryStore());
    const a = mkConn(hub, 1);
    const b = mkConn(hub, 2);
    hub.handle(a.conn, { t: 'hello', board: BOARD, client: 'aaaaaa', vv: {} });
    hub.handle(b.conn, { t: 'hello', board: BOARD, client: 'bbbbbb', vv: {} });
    hub.handle(a.conn, { t: 'ops', ops: [rect('aaaaaa', 1), rect('aaaaaa', 2)] });
    expect(a.inbox.at(-1)).toEqual({ t: 'ack', s: 2 });
    expect(b.inbox.at(-1)).toEqual({ t: 'ops', ops: [rect('aaaaaa', 1), rect('aaaaaa', 2)] });
    const c = mkConn(hub, 3);
    hub.handle(c.conn, { t: 'hello', board: BOARD, client: 'cccccc', vv: { aaaaaa: 1 } });
    expect(c.inbox[0]).toMatchObject({ t: 'welcome', ops: [rect('aaaaaa', 2)], ack: 0 });
  });

  test('stores a resent op once and refuses to skip over a gap', () => {
    const store = new MemoryStore();
    const hub = new Hub(store);
    const a = mkConn(hub, 1);
    hub.handle(a.conn, { t: 'hello', board: BOARD, client: 'aaaaaa', vv: {} });
    hub.handle(a.conn, { t: 'ops', ops: [rect('aaaaaa', 1)] });
    hub.handle(a.conn, { t: 'ops', ops: [rect('aaaaaa', 1), rect('aaaaaa', 3)] });
    expect(store.usage(BOARD).ops).toBe(1);
    expect(a.inbox.at(-1)).toEqual({ t: 'ack', s: 1 });
  });

  test('rejects an op that claims to come from someone else', () => {
    const store = new MemoryStore();
    const hub = new Hub(store);
    const a = mkConn(hub, 1);
    hub.handle(a.conn, { t: 'hello', board: BOARD, client: 'aaaaaa', vv: {} });
    hub.handle(a.conn, { t: 'ops', ops: [rect('mallory', 1)] });
    expect(store.usage(BOARD).ops).toBe(0);
    expect(a.inbox).toContainEqual(expect.objectContaining({ t: 'error', code: 'bad_request' }));
  });

  test('rate limits a flood, and the dropped ops are accepted once the client slows down', () => {
    clock = 0;
    const store = new MemoryStore();
    const hub = new Hub(store, { now: () => clock });
    const a = mkConn(hub, 1);
    hub.handle(a.conn, { t: 'hello', board: BOARD, client: 'aaaaaa', vv: {} });
    let s = 0;
    const batch = () => Array.from({ length: 500 }, () => rect('aaaaaa', ++s));
    const sent: Op[][] = [batch(), batch(), batch(), batch()];
    for (const ops of sent) hub.handle(a.conn, { t: 'ops', ops });
    expect(a.inbox).toContainEqual(expect.objectContaining({ code: 'rate_limited' }));
    expect(store.usage(BOARD).ops).toBe(1500);
    clock += 10_000;
    hub.handle(a.conn, { t: 'ops', ops: sent[3] });
    expect(store.usage(BOARD).ops).toBe(2000);
  });

  test('caps people per board and sockets per address', () => {
    const hub = new Hub(new MemoryStore());
    for (let i = 0; i < LIMITS.maxPeersPerBoard; i++) {
      const c = mkConn(hub, i, `10.0.${i}.1`);
      hub.handle(c.conn, { t: 'hello', board: BOARD, client: `client${i}`, vv: {} });
    }
    const late = mkConn(hub, 999, '9.9.9.9');
    hub.handle(late.conn, { t: 'hello', board: BOARD, client: 'latecomer', vv: {} });
    expect(late.inbox[0]).toMatchObject({ t: 'error', code: 'room_full' });

    const hub2 = new Hub(new MemoryStore());
    const opened = Array.from({ length: LIMITS.maxSocketsPerIp + 1 }, (_, i) => hub2.open({ id: i, ip: '2.2.2.2', send: () => {} }));
    expect(opened.filter(Boolean)).toHaveLength(LIMITS.maxSocketsPerIp);
  });

  test('a full board goes read-only instead of growing forever', () => {
    const store = new MemoryStore();
    store.append(BOARD, [rect('zzzzzz', 1)], [LIMITS.maxBoardBytes - 10]);
    const hub = new Hub(store);
    const a = mkConn(hub, 1);
    hub.handle(a.conn, { t: 'hello', board: BOARD, client: 'aaaaaa', vv: {} });
    hub.handle(a.conn, { t: 'ops', ops: [rect('aaaaaa', 1)] });
    expect(a.inbox).toContainEqual(expect.objectContaining({ code: 'board_full' }));
    expect(store.usage(BOARD).ops).toBe(1);
  });

  test('limits how many new boards one address can create per hour', () => {
    const hub = new Hub(new MemoryStore());
    const a = mkConn(hub, 1);
    let refused = 0;
    for (let i = 0; i <= LIMITS.newBoardsPerIpPerHour; i++) {
      hub.handle(a.conn, { t: 'hello', board: `newboard${i}x`, client: 'aaaaaa', vv: {} });
      if (a.inbox.at(-1)?.t === 'error') refused++;
    }
    expect(refused).toBe(1);
  });

  test('batches cursor moves: many moves, one message per person per flush, latest position wins', () => {
    const hub = new Hub(new MemoryStore());
    const a = mkConn(hub, 1);
    const b = mkConn(hub, 2);
    hub.handle(a.conn, { t: 'hello', board: BOARD, client: 'aaaaaa', vv: {} });
    hub.handle(b.conn, { t: 'hello', board: BOARD, client: 'bbbbbb', vv: {} });
    const before = b.inbox.length;
    for (let i = 0; i < 5; i++) hub.handle(a.conn, { t: 'cursor', x: i, y: i });
    expect(b.inbox.length).toBe(before);
    hub.flushCursors();
    expect(b.inbox.slice(before)).toEqual([{ t: 'cursors', peers: [expect.objectContaining({ client: 'aaaaaa', x: 4, y: 4 })] }]);
    expect(a.inbox.some((m) => m.t === 'cursors')).toBe(false); // nobody is sent their own cursor
    hub.flushCursors();
    expect(b.inbox.length).toBe(before + 1); // nothing moved, nothing sent
  });

  test('tells others when someone leaves', () => {
    const hub = new Hub(new MemoryStore());
    const a = mkConn(hub, 1);
    const b = mkConn(hub, 2);
    hub.handle(a.conn, { t: 'hello', board: BOARD, client: 'aaaaaa', vv: {} });
    hub.handle(b.conn, { t: 'hello', board: BOARD, client: 'bbbbbb', vv: {} });
    hub.close(a.conn);
    expect(b.inbox.at(-1)).toEqual({ t: 'leave', client: 'aaaaaa' });
  });
});

describe('validation', () => {
  test('accepts well-formed ops and rejects junk', () => {
    expect(validateOp(rect('aaaaaa', 1), 'aaaaaa')).toBe(true);
    expect(validateOp({ ...rect('aaaaaa', 1), f: { type: 'rect', onclick: 'x' } }, 'aaaaaa')).toBe(false);
    expect(validateOp({ ...rect('aaaaaa', 1), f: { color: 'red; background:url(x)' } }, 'aaaaaa')).toBe(false);
    expect(validateOp({ ...rect('aaaaaa', 1), f: { x: Infinity } }, 'aaaaaa')).toBe(false);
    expect(validateOp({ ...rect('aaaaaa', 1), f: { __proto__: 1 } }, 'aaaaaa')).toBe(false);
    expect(validateOp({ k: 'ins', sh: 'aaaaaa:1', after: null, t: 'x'.repeat(LIMITS.maxInsertChars + 1), c: 'aaaaaa', s: 1, l: 1 }, 'aaaaaa')).toBe(false);
    expect(validateOp({ k: 'set', sh: 'aaaaaa:1', f: { pts: new Array(LIMITS.maxStrokePoints * 2 + 2).fill(0) }, c: 'aaaaaa', s: 1, l: 1 }, 'aaaaaa')).toBe(false);
  });

  test('parses only known message shapes', () => {
    expect(parseClientMsg('not json')).toBeNull();
    expect(parseClientMsg('{"t":"hello","board":"x","client":"!!","vv":{}}')).toBeNull();
    expect(parseClientMsg('{"t":"cursor","x":1,"y":2}')).toEqual({ t: 'cursor', x: 1, y: 2 });
  });
});
