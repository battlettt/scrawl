// The server's brain, with no sockets or database in it, so the same code runs
// in production (src/server/index.ts) and in the convergence test.
//
// The server is a relay with a memory. It does not merge anything: merging is
// the CRDT's job and happens on every client. The server only has to
//   1. keep each client's ops in order, with no gaps and no duplicates,
//   2. forward new ops to everyone else on the board,
//   3. on (re)connect, send a client exactly the ops it is missing,
//   4. enforce the abuse limits.

import type { Op } from '../shared/crdt.ts';
import { BOARD_ID, LIMITS, type ClientMsg, type ErrorCode, type Peer, type ServerMsg, type VersionVector } from '../shared/protocol.ts';
import { validateOp } from '../shared/validate.ts';

export interface OpStore {
  /** per origin client, the highest stored seq for this board */
  versions(board: string): VersionVector;
  /** append ops (already checked to be the next in sequence) */
  append(board: string, ops: Op[], bytes: number[]): void;
  /** ops a client with version vector vv is missing, in the order the server stored them */
  missing(board: string, vv: VersionVector): Op[];
  usage(board: string): { ops: number; bytes: number };
  exists(board: string): boolean;
}

export interface Conn {
  id: number;
  ip: string;
  send(msg: ServerMsg): void;
  board?: string;
  client?: string;
  peer?: Peer;
  bucket?: TokenBucket;
  cursorBucket?: TokenBucket;
}

export class TokenBucket {
  private tokens: number;
  private last: number;
  private readonly rate: number;
  private readonly burst: number;
  private readonly now: () => number;
  constructor(rate: number, burst: number, now: () => number) {
    this.rate = rate;
    this.burst = burst;
    this.now = now;
    this.tokens = burst;
    this.last = now();
  }
  take(n: number): boolean {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.rate);
    this.last = t;
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
}

export interface HubOptions {
  now?: () => number;
  /** turn off rate limits (the fuzz test sends thousands of ops in zero time) */
  unlimited?: boolean;
}

export class Hub {
  private readonly rooms = new Map<string, Set<Conn>>();
  private readonly socketsPerIp = new Map<string, number>();
  private readonly boardsCreated = new Map<string, number[]>();
  /** boards with cursor moves not yet sent, and which connections moved */
  private readonly movedCursors = new Map<string, Set<Conn>>();
  private readonly now: () => number;
  readonly stats = { opsIn: 0, opsRejected: 0, rateLimited: 0, resyncs: 0 };

  private readonly store: OpStore;
  private readonly opts: HubOptions;

  constructor(store: OpStore, opts: HubOptions = {}) {
    this.store = store;
    this.opts = opts;
    this.now = opts.now ?? Date.now;
  }

  /** Call when a socket opens. Returns false if this IP already has too many. */
  open(conn: Conn): boolean {
    const n = this.socketsPerIp.get(conn.ip) ?? 0;
    if (!this.opts.unlimited && n >= LIMITS.maxSocketsPerIp) {
      conn.send({ t: 'error', code: 'too_many_connections', msg: 'Too many open boards from this address.' });
      return false;
    }
    this.socketsPerIp.set(conn.ip, n + 1);
    return true;
  }

  close(conn: Conn) {
    const n = (this.socketsPerIp.get(conn.ip) ?? 1) - 1;
    if (n <= 0) this.socketsPerIp.delete(conn.ip);
    else this.socketsPerIp.set(conn.ip, n);
    this.leaveRoom(conn);
  }

  private leaveRoom(conn: Conn) {
    if (!conn.board) return;
    const room = this.rooms.get(conn.board);
    if (room?.delete(conn)) {
      if (room.size === 0) this.rooms.delete(conn.board);
      else if (conn.client && ![...room].some((c) => c.client === conn.client)) {
        for (const other of room) other.send({ t: 'leave', client: conn.client });
      }
    }
  }

  peersOn(board: string): number {
    return this.rooms.get(board)?.size ?? 0;
  }

  handle(conn: Conn, msg: ClientMsg) {
    switch (msg.t) {
      case 'hello':
        return this.hello(conn, msg);
      case 'ops':
        return this.ops(conn, msg.ops);
      case 'cursor':
        return this.cursor(conn, msg.x, msg.y);
    }
  }

  private fail(conn: Conn, code: ErrorCode, msg: string) {
    conn.send({ t: 'error', code, msg });
  }

  private hello(conn: Conn, msg: Extract<ClientMsg, { t: 'hello' }>) {
    if (!BOARD_ID.test(msg.board)) return this.fail(conn, 'bad_request', 'Bad board id.');
    // A resync on the same socket keeps the room; switching boards leaves the old one.
    if (conn.board && conn.board !== msg.board) this.leaveRoom(conn);
    if (conn.client && conn.client !== msg.client) return this.fail(conn, 'bad_request', 'Client id changed.');
    let room = this.rooms.get(msg.board);
    const joining = !room?.has(conn);
    if (joining) {
      if (!this.opts.unlimited && (room?.size ?? 0) >= LIMITS.maxPeersPerBoard) {
        return this.fail(conn, 'room_full', `This board already has ${LIMITS.maxPeersPerBoard} people on it.`);
      }
      if (!this.opts.unlimited && !this.store.exists(msg.board) && !this.allowNewBoard(conn.ip)) {
        return this.fail(conn, 'rate_limited', 'Too many new boards from this address. Try again in an hour.');
      }
    } else {
      this.stats.resyncs++;
    }
    conn.board = msg.board;
    conn.client = msg.client;
    conn.peer = { client: msg.client, name: msg.name ?? 'Guest', color: msg.color ?? '#5b6cff' };
    conn.bucket ??= new TokenBucket(LIMITS.opsPerSecond, LIMITS.opsBurst, this.now);
    conn.cursorBucket ??= new TokenBucket(LIMITS.cursorsPerSecond, LIMITS.cursorsPerSecond, this.now);
    if (!room) this.rooms.set(msg.board, (room = new Set()));
    room.add(conn);

    const missing = this.store.missing(msg.board, msg.vv).filter((op) => op.c !== msg.client);
    const ack = this.store.versions(msg.board)[msg.client] ?? 0;
    const peers = [...room].filter((c) => c !== conn && c.peer).map((c) => c.peer!);
    conn.send({ t: 'welcome', ops: missing, ack, peers });
    if (joining) for (const other of room) if (other !== conn) other.send({ t: 'presence', peer: conn.peer });
  }

  private allowNewBoard(ip: string): boolean {
    const hourAgo = this.now() - 3600_000;
    const recent = (this.boardsCreated.get(ip) ?? []).filter((t) => t > hourAgo);
    if (recent.length >= LIMITS.newBoardsPerIpPerHour) return false;
    recent.push(this.now());
    this.boardsCreated.set(ip, recent);
    return true;
  }

  private ops(conn: Conn, ops: unknown[]) {
    if (!conn.board || !conn.client) return this.fail(conn, 'bad_request', 'Say hello first.');
    if (ops.length === 0) return;
    if (!this.opts.unlimited && !conn.bucket!.take(ops.length)) {
      // Drop the batch. The client keeps unacked ops and resends them later, so nothing is lost.
      this.stats.rateLimited++;
      return this.fail(conn, 'rate_limited', 'Slow down: too many edits per second.');
    }
    const board = conn.board;
    let next = (this.store.versions(board)[conn.client] ?? 0) + 1;
    const accepted: Op[] = [];
    const sizes: number[] = [];
    const usage = this.store.usage(board);
    for (const op of ops) {
      if (!validateOp(op, conn.client)) {
        this.stats.opsRejected++;
        this.fail(conn, 'bad_request', 'Rejected a malformed edit.');
        break;
      }
      if (op.s < next) continue; // already stored: a resend after a lost ack
      if (op.s > next) break; // gap: wait for the client to resend from `next`
      const bytes = JSON.stringify(op).length;
      if (
        !this.opts.unlimited &&
        (usage.ops + accepted.length >= LIMITS.maxBoardOps || usage.bytes + bytes > LIMITS.maxBoardBytes)
      ) {
        this.fail(conn, 'board_full', 'This board is full and is now read-only. Start a new board.');
        break;
      }
      usage.bytes += bytes;
      accepted.push(op);
      sizes.push(bytes);
      next++;
    }
    if (accepted.length) {
      this.store.append(board, accepted, sizes);
      this.stats.opsIn += accepted.length;
      const room = this.rooms.get(board)!;
      const msg: ServerMsg = { t: 'ops', ops: accepted }; // one object, so the socket layer encodes it once
      for (const other of room) if (other !== conn) other.send(msg);
    }
    conn.send({ t: 'ack', s: next - 1 });
  }

  private cursor(conn: Conn, x: number, y: number) {
    if (!conn.board || !conn.peer) return;
    if (!this.opts.unlimited && !conn.cursorBucket!.take(1)) return;
    conn.peer = { ...conn.peer, x, y };
    let moved = this.movedCursors.get(conn.board);
    if (!moved) this.movedCursors.set(conn.board, (moved = new Set()));
    moved.add(conn);
  }

  /**
   * Send every board's cursor moves since the last flush, one message per
   * person instead of one per move. Called every LIMITS.cursorFlushMs.
   * With 10 people moving their mouse 10 times a second this turns 900
   * frames a second per board into 200.
   */
  flushCursors() {
    for (const [board, moved] of this.movedCursors) {
      const room = this.rooms.get(board);
      if (!room) continue;
      for (const other of room) {
        const peers: Peer[] = [];
        for (const c of moved) if (c !== other && room.has(c) && c.peer) peers.push(c.peer);
        if (peers.length) other.send({ t: 'cursors', peers });
      }
    }
    this.movedCursors.clear();
  }
}

/** In-memory store, used by tests. */
export class MemoryStore implements OpStore {
  private readonly boards = new Map<string, { ops: Op[]; vv: VersionVector; bytes: number }>();
  private b(board: string) {
    let x = this.boards.get(board);
    if (!x) this.boards.set(board, (x = { ops: [], vv: {}, bytes: 0 }));
    return x;
  }
  versions(board: string) {
    return this.boards.get(board)?.vv ?? {};
  }
  append(board: string, ops: Op[], bytes: number[]) {
    const x = this.b(board);
    ops.forEach((op, i) => {
      x.ops.push(op);
      x.vv[op.c] = op.s;
      x.bytes += bytes[i];
    });
  }
  missing(board: string, vv: VersionVector) {
    return (this.boards.get(board)?.ops ?? []).filter((op) => op.s > (vv[op.c] ?? 0));
  }
  usage(board: string) {
    const x = this.boards.get(board);
    return { ops: x?.ops.length ?? 0, bytes: x?.bytes ?? 0 };
  }
  exists(board: string) {
    return this.boards.has(board);
  }
}
