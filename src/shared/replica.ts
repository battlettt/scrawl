// One client's copy of a board plus the bookkeeping that gets its edits to the
// server exactly once and fills any gaps after a disconnect. It does no I/O:
// the browser wraps it with a WebSocket and localStorage, and the convergence
// test wraps it with a deliberately unreliable fake network.

import { Doc, type Op, type OpBody } from './crdt.ts';
import { LIMITS, type ClientMsg, type ServerMsg, type VersionVector } from './protocol.ts';

export interface ReplicaState {
  client: string;
  seq: number;
  /** every op this replica knows, in the order it learned them */
  ops: Op[];
  ack: number;
}

export class Replica {
  readonly doc = new Doc();
  readonly client: string;
  /** our own sequence number; our op n has s = n */
  seq = 0;
  /** highest of our own ops the server has confirmed storing */
  ack = 0;
  /** per origin: highest seq applied with no gap before it */
  readonly vv: VersionVector = {};
  /** ops from the server that arrived ahead of a gap */
  private readonly ahead = new Map<string, Map<number, Op>>();
  /** our own ops, index i holds seq i + 1 (kept so they can be resent until acked) */
  private readonly mine: Op[] = [];
  /** every op applied, for persistence */
  readonly log: Op[] = [];
  /** set when we saw a gap and should ask the server to fill it */
  needsResync = false;

  constructor(client: string) {
    this.client = client;
  }

  /** Make a local edit: apply it now (optimistic) and queue it for the server. */
  local(body: OpBody): Op {
    this.seq += 1;
    const op = { ...body, c: this.client, s: this.seq, l: this.doc.lamport + 1 } as Op;
    this.doc.apply(op);
    this.vv[this.client] = this.seq;
    this.mine.push(op);
    this.log.push(op);
    return op;
  }

  /** New id for a shape created by the next local op. */
  nextShapeId(): string {
    return `${this.client}:${this.seq + 1}`;
  }

  hello(board: string, extra: { name?: string; color?: string } = {}): ClientMsg {
    this.needsResync = false;
    return { t: 'hello', board, client: this.client, vv: { ...this.vv }, ...extra };
  }

  /** Our ops the server has not confirmed, in chunks that fit one message each. */
  unacked(): ClientMsg[] {
    const out: ClientMsg[] = [];
    for (let i = this.ack; i < this.mine.length; i += LIMITS.maxOpsPerMessage) {
      out.push({ t: 'ops', ops: this.mine.slice(i, i + LIMITS.maxOpsPerMessage) });
    }
    return out;
  }

  pendingCount(): number {
    return this.mine.length - this.ack;
  }

  /** Handle a server message. Returns messages to send back, if any. */
  receive(msg: ServerMsg): ClientMsg[] {
    switch (msg.t) {
      case 'welcome':
        this.ack = Math.max(this.ack, Math.min(msg.ack, this.seq));
        this.ingest(msg.ops);
        return this.unacked();
      case 'ack':
        this.ack = Math.max(this.ack, Math.min(msg.s, this.seq));
        return [];
      case 'ops':
        this.ingest(msg.ops);
        return [];
      default:
        return [];
    }
  }

  private ingest(ops: Op[]) {
    for (const op of ops) {
      if (op.c === this.client) continue;
      const have = this.vv[op.c] ?? 0;
      if (op.s <= have) continue; // already applied (duplicate)
      if (op.s > have + 1) {
        // gap: hold it and ask the server for what we missed
        let m = this.ahead.get(op.c);
        if (!m) this.ahead.set(op.c, (m = new Map()));
        m.set(op.s, op);
        this.needsResync = true;
        continue;
      }
      this.applyRemote(op);
      const m = this.ahead.get(op.c);
      if (m) {
        let next = m.get(this.vv[op.c] + 1);
        while (next) {
          m.delete(next.s);
          this.applyRemote(next);
          next = m.get(this.vv[op.c] + 1);
        }
        for (const s of m.keys()) if (s <= this.vv[op.c]) m.delete(s);
        if (m.size === 0) this.ahead.delete(op.c);
      }
    }
  }

  private applyRemote(op: Op) {
    this.doc.apply(op);
    this.vv[op.c] = op.s;
    this.log.push(op);
  }

  // ---- persistence (offline edits survive a reload) ------------------------

  save(): ReplicaState {
    return { client: this.client, seq: this.seq, ops: this.log, ack: this.ack };
  }

  static load(state: ReplicaState): Replica {
    const r = new Replica(state.client);
    for (const op of state.ops) {
      if (op.c === r.client) {
        r.doc.apply(op);
        r.mine.push(op);
        r.log.push(op);
      } else if (op.s === (r.vv[op.c] ?? 0) + 1) {
        r.applyRemote(op);
      }
    }
    r.seq = r.mine.length;
    if (r.seq > 0) r.vv[r.client] = r.seq;
    r.ack = Math.min(state.ack, r.seq);
    return r;
  }
}
