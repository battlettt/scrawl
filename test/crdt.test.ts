import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { Doc, type Op } from '../src/shared/crdt.ts';
import { Replica } from '../src/shared/replica.ts';

const sync = (from: Replica, to: Replica) => {
  for (const op of from.log) to.doc.apply(op);
};

describe('last-writer-wins fields', () => {
  test('the later Lamport time wins, whichever arrives first', () => {
    const a = new Doc();
    const b = new Doc();
    const create: Op = { k: 'set', sh: 'aaaaaa:1', f: { type: 'rect', x: 0 }, c: 'aaaaaa', s: 1, l: 1 };
    const move1: Op = { k: 'set', sh: 'aaaaaa:1', f: { x: 10 }, c: 'aaaaaa', s: 2, l: 2 };
    const move2: Op = { k: 'set', sh: 'aaaaaa:1', f: { x: 20 }, c: 'bbbbbb', s: 1, l: 3 };
    for (const op of [create, move1, move2]) a.apply(op);
    for (const op of [move2, move1, create]) b.apply(op);
    expect(a.snapshot()).toBe(b.snapshot());
    expect(a.get(a.shapes.get('aaaaaa:1')!, 'x')).toBe(20);
  });

  test('equal Lamport times are broken by client id, the same way everywhere', () => {
    const a = new Doc();
    const b = new Doc();
    const x: Op = { k: 'set', sh: 'aaaaaa:1', f: { color: '#111111' }, c: 'aaaaaa', s: 2, l: 5 };
    const y: Op = { k: 'set', sh: 'aaaaaa:1', f: { color: '#222222' }, c: 'zzzzzz', s: 1, l: 5 };
    a.apply(x);
    a.apply(y);
    b.apply(y);
    b.apply(x);
    expect(a.get(a.shapes.get('aaaaaa:1')!, 'color')).toBe('#222222');
    expect(a.snapshot()).toBe(b.snapshot());
  });

  test('delete wins over a concurrent move', () => {
    const a = new Replica('aaaaaa');
    const b = new Replica('bbbbbb');
    const sh = a.nextShapeId();
    a.local({ k: 'set', sh, f: { type: 'rect', x: 0, y: 0 } });
    sync(a, b);
    a.local({ k: 'del', sh });
    b.local({ k: 'set', sh, f: { x: 99 } });
    sync(a, b);
    sync(b, a);
    expect(a.doc.visibleShapes()).toHaveLength(0);
    expect(a.doc.snapshot()).toBe(b.doc.snapshot());
  });
});

describe('RGA text in sticky notes', () => {
  const note = () => {
    const a = new Replica('aaaaaa');
    const sh = a.nextShapeId();
    a.local({ k: 'set', sh, f: { type: 'note' } });
    a.local({ k: 'ins', sh, after: null, t: 'cat' });
    const b = new Replica('bbbbbb');
    sync(a, b);
    return { a, b, sh };
  };

  test('two people typing at the same spot keep both words, unmixed', () => {
    const { a, b, sh } = note();
    const end = (r: Replica) => r.doc.text(r.doc.shapes.get(sh)!).ids.at(-1)!;
    a.local({ k: 'ins', sh, after: end(a), t: ' nap' });
    b.local({ k: 'ins', sh, after: end(b), t: ' hat' });
    sync(a, b);
    sync(b, a);
    const ta = a.doc.text(a.doc.shapes.get(sh)!).str;
    expect(ta).toBe(b.doc.text(b.doc.shapes.get(sh)!).str);
    expect([' nap hat', ' hat nap'].map((s) => 'cat' + s)).toContain(ta);
  });

  test('typing after a character someone else deleted still lands in the right place', () => {
    const { a, b, sh } = note();
    const ids = a.doc.text(a.doc.shapes.get(sh)!).ids;
    a.local({ k: 'rm', sh, ids: [ids[2]] }); // "ca"
    b.local({ k: 'ins', sh, after: ids[2], t: 's' }); // "cats"
    sync(a, b);
    sync(b, a);
    expect(a.doc.text(a.doc.shapes.get(sh)!).str).toBe('cas');
    expect(a.doc.snapshot()).toBe(b.doc.snapshot());
  });

  test('an insert that arrives before its anchor waits, then applies', () => {
    const a = new Replica('aaaaaa');
    const sh = a.nextShapeId();
    const ops = [
      a.local({ k: 'set', sh, f: { type: 'note' } }),
      a.local({ k: 'ins', sh, after: null, t: 'ab' }),
    ];
    const second = a.local({ k: 'ins', sh, after: 'aaaaaa.2.1', t: 'c' });
    const d = new Doc();
    d.apply(second);
    expect(d.pendingCount()).toBe(1);
    for (const op of ops) d.apply(op);
    expect(d.pendingCount()).toBe(0);
    expect(d.text(d.shapes.get(sh)!).str).toBe('abc');
  });

  test('a delete that arrives before the text it deletes is remembered', () => {
    const d = new Doc();
    d.apply({ k: 'rm', sh: 'aaaaaa:1', ids: ['aaaaaa.2.0'], c: 'bbbbbb', s: 1, l: 9 });
    d.apply({ k: 'set', sh: 'aaaaaa:1', f: { type: 'note' }, c: 'aaaaaa', s: 1, l: 1 });
    d.apply({ k: 'ins', sh: 'aaaaaa:1', after: null, t: 'hi', c: 'aaaaaa', s: 2, l: 2 });
    expect(d.text(d.shapes.get('aaaaaa:1')!).str).toBe('i');
    expect(d.pendingCount()).toBe(0);
  });
});

test('property: any permutation of any op set, with duplicates, gives the same state', () => {
  const opArb = fc.oneof(
    fc.record({ k: fc.constant('set' as const), x: fc.integer({ min: 0, max: 9 }) }),
    fc.record({ k: fc.constant('ins' as const), pos: fc.nat(), t: fc.string({ minLength: 1, maxLength: 3 }) }),
    fc.record({ k: fc.constant('rm' as const), pos: fc.nat() }),
    fc.record({ k: fc.constant('del' as const) }),
  );
  fc.assert(
    fc.property(fc.array(fc.tuple(fc.integer({ min: 0, max: 2 }), opArb), { maxLength: 60 }), fc.integer(), (script, seed) => {
      // Three replicas edit one note, syncing at random points, to build a realistic concurrent op set.
      const reps = [new Replica('aaaaaa'), new Replica('bbbbbb'), new Replica('cccccc')];
      const sh = reps[0].nextShapeId();
      reps[0].local({ k: 'set', sh, f: { type: 'note' } });
      for (const r of reps.slice(1)) sync(reps[0], r);
      script.forEach(([who, e], n) => {
        const r = reps[who];
        const ids = r.doc.text(r.doc.shapes.get(sh)!).ids;
        if (e.k === 'set') r.local({ k: 'set', sh, f: { x: e.x } });
        else if (e.k === 'del') r.local({ k: 'del', sh });
        else if (e.k === 'ins') r.local({ k: 'ins', sh, after: ids.length ? ids[e.pos % (ids.length + 1)] ?? null : null, t: e.t });
        else if (ids.length) r.local({ k: 'rm', sh, ids: [ids[e.pos % ids.length]] });
        if (n % 7 === seed % 7) for (const other of reps) if (other !== r) sync(r, other);
      });
      const all = reps.flatMap((r) => r.log.filter((op) => op.c === r.client));
      const forward = new Doc();
      for (const op of all) forward.apply(op);
      const backward = new Doc();
      for (const op of [...all].reverse()) backward.apply(op);
      for (const op of all) backward.apply(op); // and every op again: idempotent
      expect(backward.snapshot()).toBe(forward.snapshot());
    }),
    { numRuns: 300 },
  );
});

test('offline edits survive a page reload and are sent on reconnect', () => {
  const a = new Replica('aaaaaa');
  const sh = a.nextShapeId();
  a.local({ k: 'set', sh, f: { type: 'rect', x: 1 } });
  a.receive({ t: 'ack', s: 1 });
  a.local({ k: 'set', sh, f: { x: 2 } }); // made offline, never acked
  const restored = Replica.load(JSON.parse(JSON.stringify(a.save())));
  expect(restored.doc.snapshot()).toBe(a.doc.snapshot());
  expect(restored.pendingCount()).toBe(1);
  const out = restored.receive({ t: 'welcome', ops: [], ack: 1, peers: [] });
  expect(out).toEqual([{ t: 'ops', ops: [expect.objectContaining({ s: 2 })] }]);
});
