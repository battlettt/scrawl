// A whole scrawl deployment in one process: the real Hub, real Replicas, and a
// fake network between them that drops, duplicates, reorders and cuts
// connections on purpose. Driven by a seeded random number generator so any
// failure can be replayed exactly from its seed.

import { Doc, type Op, type OpBody } from '../src/shared/crdt.ts';
import type { ClientMsg, ServerMsg } from '../src/shared/protocol.ts';
import { Replica } from '../src/shared/replica.ts';
import { Hub, MemoryStore, type Conn } from '../src/server/hub.ts';

export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SimParams {
  seed: number;
  clients: number;
  steps: number;
  /** probability a delivered message is lost */
  drop: number;
  /** probability a delivered message is also delivered again later */
  dup: number;
  /** probability we deliver a random queued message instead of the oldest */
  reorder: number;
  /** probability per step that some client's connection drops or comes back */
  flap: number;
}

export interface SimResult {
  converged: boolean;
  snapshots: string[];
  reference: string;
  opsCreated: number;
  opsStored: number;
  unacked: number;
  stats: { delivered: number; dropped: number; duplicated: number; reordered: number; disconnects: number; offlineEdits: number };
}

const BOARD = 'fuzzboard01';
const TYPES = ['rect', 'ellipse', 'line', 'pen', 'note'] as const;
const COLORS = ['#e5484d', '#3e63dd', '#30a46c', '#f5d90a', '#11181c'];
const ALPHABET = 'abcxyz ';

export function simulate(p: SimParams): SimResult {
  const r = rng(p.seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const store = new MemoryStore();
  const hub = new Hub(store, { unlimited: true });
  const stats = { delivered: 0, dropped: 0, duplicated: 0, reordered: 0, disconnects: 0, offlineEdits: 0 };

  const replicas = Array.from({ length: p.clients }, (_, i) => new Replica(`client${i}x`));
  const toServer: ClientMsg[][] = replicas.map(() => []);
  const toClient: ServerMsg[][] = replicas.map(() => []);
  const conns: (Conn | null)[] = replicas.map(() => null);
  let nextConnId = 1;

  const connect = (i: number) => {
    const conn: Conn = {
      id: nextConnId++,
      ip: `10.0.0.${i}`,
      send: (msg) => {
        if (conns[i] === conn) toClient[i].push(msg); // messages to a dead socket vanish
      },
    };
    conns[i] = conn;
    hub.open(conn);
    toServer[i].push(replicas[i].hello(BOARD));
  };
  const disconnect = (i: number) => {
    const conn = conns[i]!;
    conns[i] = null;
    hub.close(conn);
    toServer[i].length = 0; // in flight when the Wi-Fi dropped: gone
    toClient[i].length = 0;
    stats.disconnects++;
  };
  replicas.forEach((_, i) => connect(i));

  const take = <T>(q: T[], lossy: boolean): T | undefined => {
    if (q.length === 0) return undefined;
    let idx = 0;
    if (lossy && q.length > 1 && r() < p.reorder) {
      idx = Math.floor(r() * q.length);
      if (idx > 0) stats.reordered++;
    }
    const [m] = q.splice(idx, 1);
    if (lossy && r() < p.dup) {
      q.push(m);
      stats.duplicated++;
    }
    if (lossy && r() < p.drop) {
      stats.dropped++;
      return undefined;
    }
    if (lossy) stats.delivered++;
    return m;
  };

  const toServerStep = (i: number, lossy: boolean) => {
    const m = take(toServer[i], lossy);
    if (m && conns[i]) hub.handle(conns[i]!, m);
  };
  const toClientStep = (i: number, lossy: boolean) => {
    const m = take(toClient[i], lossy);
    if (!m || !conns[i]) return;
    const replies = replicas[i].receive(m);
    toServer[i].push(...replies);
    if (replicas[i].needsResync) toServer[i].push(replicas[i].hello(BOARD));
  };

  const randomEdit = (rep: Replica): OpBody => {
    const doc = rep.doc;
    const visible = doc.visibleShapes();
    const notes = visible.filter((s) => doc.get(s, 'type') === 'note');
    const roll = r();
    if (roll < 0.35 && notes.length) {
      const note = pick(notes);
      const { ids } = doc.text(note);
      const at = Math.floor(r() * (ids.length + 1));
      const len = 1 + Math.floor(r() * 4);
      let t = '';
      for (let k = 0; k < len; k++) t += pick(ALPHABET.split(''));
      return { k: 'ins', sh: note.id, after: at === 0 ? null : ids[at - 1], t };
    }
    if (roll < 0.5 && notes.length) {
      const note = pick(notes);
      const { ids } = doc.text(note);
      if (ids.length) {
        const start = Math.floor(r() * ids.length);
        return { k: 'rm', sh: note.id, ids: ids.slice(start, start + 1 + Math.floor(r() * 3)) };
      }
    }
    if (roll < 0.75 && visible.length) {
      const s = pick(visible);
      const which = r();
      if (which < 0.5) return { k: 'set', sh: s.id, f: { x: Math.floor(r() * 1000), y: Math.floor(r() * 1000) } };
      if (which < 0.8) return { k: 'set', sh: s.id, f: { color: pick(COLORS) } };
      return { k: 'set', sh: s.id, f: { z: Math.floor(r() * 10) } };
    }
    if (roll < 0.82 && visible.length > 2) return { k: 'del', sh: pick(visible).id };
    const type = pick(TYPES);
    const f: Record<string, number | string | number[]> = {
      type,
      x: Math.floor(r() * 1000),
      y: Math.floor(r() * 1000),
      w: 50 + Math.floor(r() * 100),
      h: 50 + Math.floor(r() * 100),
      color: pick(COLORS),
      z: Math.floor(r() * 10),
    };
    if (type === 'pen') f.pts = [0, 0, 3, 4, 8, 9];
    return { k: 'set', sh: rep.nextShapeId(), f };
  };

  for (let step = 0; step < p.steps; step++) {
    const i = Math.floor(r() * p.clients);
    const roll = r();
    if (roll < 0.3) {
      const op = replicas[i].local(randomEdit(replicas[i]));
      if (conns[i]) toServer[i].push({ t: 'ops', ops: [op] });
      else stats.offlineEdits++;
    } else if (roll < 0.6) {
      toServerStep(i, true);
    } else if (roll < 0.9) {
      toClientStep(i, true);
    } else if (roll < 0.9 + p.flap) {
      if (conns[i]) disconnect(i);
      else connect(i);
    } else if (conns[i]) {
      // the client's resend timer: anything not acked yet goes again
      toServer[i].push(...replicas[i].unacked());
      if (replicas[i].needsResync) toServer[i].push(replicas[i].hello(BOARD));
    }
  }

  // The network heals. Everyone reconnects, and we let messages flow in order with no loss.
  replicas.forEach((_, i) => {
    if (!conns[i]) connect(i);
  });
  // A healthy run settles in a few thousand messages. A broken one can resync
  // forever, so cap it and let the assertions report the divergence.
  let budget = 2_000_000;
  for (let round = 0; round < 4; round++) {
    replicas.forEach((rep, i) => toServer[i].push(rep.hello(BOARD), ...rep.unacked()));
    let busy = true;
    while (busy && budget-- > 0) {
      busy = false;
      for (let i = 0; i < p.clients; i++) {
        while (toServer[i].length && budget-- > 0) {
          toServerStep(i, false);
          busy = true;
        }
        while (toClient[i].length && budget-- > 0) {
          toClientStep(i, false);
          busy = true;
        }
      }
    }
  }

  // Ground truth: every op anyone ever made, applied to a fresh doc in a random order.
  const all: Op[] = replicas.flatMap((rep) => rep.log.filter((op) => op.c === rep.client));
  for (let k = all.length - 1; k > 0; k--) {
    const j = Math.floor(r() * (k + 1));
    [all[k], all[j]] = [all[j], all[k]];
  }
  const ref = new Doc();
  for (const op of all) ref.apply(op);
  const reference = ref.snapshot();

  const snapshots = replicas.map((rep) => rep.doc.snapshot());
  return {
    converged: snapshots.every((s) => s === reference),
    snapshots,
    reference,
    opsCreated: all.length,
    opsStored: store.usage(BOARD).ops,
    unacked: replicas.reduce((n, rep) => n + rep.pendingCount(), 0),
    stats,
  };
}
