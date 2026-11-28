// The convergence proof. fast-check generates network conditions (how many
// clients, how lossy, how jumpy), the simulator runs a session with the real
// server logic and real client sync code, and we assert:
//
//   1. every client ends with a byte-identical board (tombstones included),
//   2. that board equals a fresh replay of every op anyone ever made, in a
//      random order, so no one's work was lost and order did not matter,
//   3. the server stored each op exactly once and nothing is left unacked.
//
// FUZZ_RUNS sets how many sessions to generate (default 300; CI runs 2,000).
// FUZZ_REPORT=path writes the totals as JSON for docs/convergence.md.

import { writeFileSync } from 'node:fs';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { simulate, type SimParams } from './sim.ts';

const RUNS = Number(process.env.FUZZ_RUNS ?? 300);

test(`${RUNS} random sessions on a lossy network all converge`, () => {
  const totals = { runs: 0, clients: 0, ops: 0, delivered: 0, dropped: 0, duplicated: 0, reordered: 0, disconnects: 0, offlineEdits: 0, maxClients: 0, maxOps: 0 };
  const started = Date.now();
  fc.assert(
    fc.property(
      fc.record({
        seed: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
        clients: fc.integer({ min: 2, max: 8 }),
        steps: fc.integer({ min: 50, max: 1500 }),
        drop: fc.double({ min: 0, max: 0.3, noNaN: true }),
        dup: fc.double({ min: 0, max: 0.2, noNaN: true }),
        reorder: fc.double({ min: 0, max: 0.5, noNaN: true }),
        flap: fc.double({ min: 0, max: 0.05, noNaN: true }),
      }),
      (p: SimParams) => {
        const res = simulate(p);
        if (!res.converged) {
          const bad = res.snapshots.findIndex((s) => s !== res.reference);
          throw new Error(`client ${bad} diverged (seed ${p.seed})\nclient:    ${res.snapshots[bad].slice(0, 600)}\nreference: ${res.reference.slice(0, 600)}`);
        }
        expect(res.unacked).toBe(0);
        expect(res.opsStored).toBe(res.opsCreated);
        totals.runs++;
        totals.clients += p.clients;
        totals.ops += res.opsCreated;
        totals.maxClients = Math.max(totals.maxClients, p.clients);
        totals.maxOps = Math.max(totals.maxOps, res.opsCreated);
        for (const k of ['delivered', 'dropped', 'duplicated', 'reordered', 'disconnects', 'offlineEdits'] as const) totals[k] += res.stats[k];
      },
    ),
    { numRuns: RUNS },
  );
  const seconds = (Date.now() - started) / 1000;
  console.log(JSON.stringify({ ...totals, seconds }));
  if (process.env.FUZZ_REPORT) writeFileSync(process.env.FUZZ_REPORT, JSON.stringify({ ...totals, seconds }, null, 2) + '\n');
}, 600_000);

test('a nasty fixed case: 8 clients, 30% loss, heavy reordering and flapping', () => {
  const res = simulate({ seed: 424242, clients: 8, steps: 4000, drop: 0.3, dup: 0.2, reorder: 0.5, flap: 0.05 });
  expect(res.converged).toBe(true);
  expect(res.stats.offlineEdits).toBeGreaterThan(0);
  expect(res.opsStored).toBe(res.opsCreated);
});
