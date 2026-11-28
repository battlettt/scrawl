// The board's data type: a hand-written operation-based CRDT.
//
// A board is a set of shapes. Each shape is a map of last-writer-wins
// registers (x, y, colour, ...) plus, for sticky notes, a sequence of
// characters merged with RGA (Replicated Growable Array).
//
// Every operation can be applied in any order, any number of times, on any
// replica, and all replicas that have applied the same set of operations end
// up in exactly the same state. test/convergence.test.ts checks that claim by
// simulating many clients on a network that drops, duplicates and reorders
// messages. docs/adr/0001 explains why this design and not OT or plain LWW.

export type ClientId = string;
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Fields every operation carries: who made it, their sequence number, and a Lamport time. */
export interface OpMeta {
  /** origin client id */
  c: ClientId;
  /** per-client sequence number, starting at 1, no gaps */
  s: number;
  /** Lamport timestamp; ties broken by client id */
  l: number;
}

export type OpBody =
  /** create a shape or overwrite some of its fields */
  | { k: 'set'; sh: string; f: Record<string, Json> }
  /** delete a shape (permanent; remove wins over concurrent edits) */
  | { k: 'del'; sh: string }
  /** insert text t into a note, right after character `after` (null = at the start) */
  | { k: 'ins'; sh: string; after: string | null; t: string }
  /** delete characters from a note */
  | { k: 'rm'; sh: string; ids: string[] };

export type Op = OpMeta & OpBody;

export const opKey = (op: { c: string; s: number }) => `${op.c}:${op.s}`;
/** id of the i-th character inserted by an `ins` op */
export const charId = (op: { c: string; s: number }, i: number) => `${op.c}.${op.s}.${i}`;

interface Register {
  v: Json;
  l: number;
  c: ClientId;
}

export interface Char {
  id: string;
  l: number;
  c: ClientId;
  ch: string;
  /** tombstone: deleted characters stay so later inserts can still find their anchor */
  del: boolean;
}

export interface ShapeState {
  id: string;
  fields: Map<string, Register>;
  deleted: boolean;
  text: Char[];
}

/** total order on (lamport, client): later Lamport wins, client id breaks ties */
export function cmpStamp(al: number, ac: string, bl: number, bc: string): number {
  if (al !== bl) return al < bl ? -1 : 1;
  if (ac === bc) return 0;
  return ac < bc ? -1 : 1;
}

export class Doc {
  readonly shapes = new Map<string, ShapeState>();
  /** highest Lamport time seen; the next local op uses lamport + 1 */
  lamport = 0;
  private readonly chars = new Map<string, { shape: ShapeState; char: Char }>();
  /** inserts whose anchor character has not arrived yet, keyed by that anchor */
  private readonly waitingForAnchor = new Map<string, Op[]>();
  /** deletes of characters that have not arrived yet */
  private readonly earlyRemovals = new Set<string>();
  /** listeners for UI re-render */
  private readonly listeners = new Set<() => void>();

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }

  private shape(id: string): ShapeState {
    let s = this.shapes.get(id);
    if (!s) {
      s = { id, fields: new Map(), deleted: false, text: [] };
      this.shapes.set(id, s);
    }
    return s;
  }

  /** Apply an operation. Safe to call twice with the same op and in any order. */
  apply(op: Op): void {
    const top = op.k === 'ins' ? op.l + op.t.length - 1 : op.l;
    if (top > this.lamport) this.lamport = top;
    switch (op.k) {
      case 'set': {
        const s = this.shape(op.sh);
        for (const [k, v] of Object.entries(op.f)) {
          const cur = s.fields.get(k);
          if (!cur || cmpStamp(op.l, op.c, cur.l, cur.c) > 0) s.fields.set(k, { v, l: op.l, c: op.c });
        }
        break;
      }
      case 'del':
        this.shape(op.sh).deleted = true;
        break;
      case 'ins':
        this.integrate(op);
        break;
      case 'rm':
        for (const id of op.ids) {
          const hit = this.chars.get(id);
          if (hit) hit.char.del = true;
          else this.earlyRemovals.add(id);
        }
        break;
    }
    this.emit();
  }

  /** RGA insert: place each new character after its anchor, skipping over any newer siblings. */
  private integrate(op: Op & { k: 'ins' }) {
    if (op.after !== null && !this.chars.has(op.after)) {
      const list = this.waitingForAnchor.get(op.after) ?? [];
      list.push(op);
      this.waitingForAnchor.set(op.after, list);
      return;
    }
    const s = this.shape(op.sh);
    if (op.after !== null && this.chars.get(op.after)!.shape !== s) return; // anchor in another shape: invalid, ignore
    let anchor = op.after;
    const born: string[] = [];
    for (let i = 0; i < op.t.length; i++) {
      const id = charId(op, i);
      if (this.chars.has(id)) {
        anchor = id;
        continue; // duplicate delivery
      }
      const char: Char = { id, l: op.l + i, c: op.c, ch: op.t[i], del: false };
      let at = anchor === null ? 0 : s.text.indexOf(this.chars.get(anchor)!.char) + 1;
      while (at < s.text.length && cmpStamp(s.text[at].l, s.text[at].c, char.l, char.c) > 0) at++;
      s.text.splice(at, 0, char);
      this.chars.set(id, { shape: s, char });
      if (this.earlyRemovals.delete(id)) char.del = true;
      born.push(id);
      anchor = id;
    }
    for (const id of born) {
      const waiting = this.waitingForAnchor.get(id);
      if (waiting) {
        this.waitingForAnchor.delete(id);
        for (const w of waiting) this.integrate(w as Op & { k: 'ins' });
      }
    }
  }

  // ---- reading -------------------------------------------------------------

  isVisible(s: ShapeState): boolean {
    return !s.deleted && s.fields.has('type');
  }

  get(s: ShapeState, k: string): Json | undefined {
    return s.fields.get(k)?.v;
  }

  visibleShapes(): ShapeState[] {
    const out: ShapeState[] = [];
    for (const s of this.shapes.values()) if (this.isVisible(s)) out.push(s);
    // paint order: z first, then id so every replica draws overlaps the same way
    return out.sort((a, b) => {
      const za = Number(this.get(a, 'z') ?? 0);
      const zb = Number(this.get(b, 'z') ?? 0);
      return za - zb || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
  }

  /** visible text of a note and the id of each visible character */
  text(s: ShapeState): { str: string; ids: string[] } {
    let str = '';
    const ids: string[] = [];
    for (const ch of s.text) {
      if (!ch.del) {
        str += ch.ch;
        ids.push(ch.id);
      }
    }
    return { str, ids };
  }

  /** how many ops are parked waiting for something; 0 once a replica has caught up */
  pendingCount(): number {
    let n = this.earlyRemovals.size;
    for (const l of this.waitingForAnchor.values()) n += l.length;
    return n;
  }

  /**
   * Canonical dump of the whole state, tombstones included. Two replicas are
   * converged exactly when their snapshots are equal strings.
   */
  snapshot(): string {
    const ids = [...this.shapes.keys()].sort();
    const out = ids.map((id) => {
      const s = this.shapes.get(id)!;
      const fields = [...s.fields.keys()].sort().map((k) => [k, s.fields.get(k)!.v]);
      return { id, deleted: s.deleted, fields, text: s.text.map((c) => `${c.id}${c.del ? '-' : '+'}${c.ch}`) };
    });
    return JSON.stringify({ shapes: out, pending: this.pendingCount() });
  }
}
