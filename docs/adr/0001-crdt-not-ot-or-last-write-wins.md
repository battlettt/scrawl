# ADR 0001: Merge edits with a hand-written CRDT, not operational transform or last-write-wins

**Status:** accepted

## Context

Several people edit one board at the same time, and any of them can lose their connection for seconds or hours and keep drawing. When they come back, their edits and everyone else's have to end up as one board that is identical on every screen, and nobody's work may silently disappear.

The board has two kinds of data with different needs:

- **Shapes** (rectangles, lines, freehand strokes, notes) with properties like position and colour. Two people dragging the same shape at once is a conflict, but only one final position makes sense.
- **Text inside sticky notes.** Two people typing in the same note at once is common, and both sentences should survive.

Three ways to merge were considered.

| | Last-write-wins on whole objects | Operational transform (OT) | CRDT |
|---|---|---|---|
| How it merges | newest version of the object replaces the old | the server rewrites each incoming edit against every edit it has not seen | edits are designed to commute: any order gives the same result |
| Offline for an hour | the whole note is overwritten by whoever saved last | the server must transform a long offline history against a long online history; correct but the hard path in OT | ops are just applied; nothing special |
| Needs a central server to decide | yes (a clock) | yes, a single ordering authority | no; the server only relays and stores |
| Two people typing in one note | one person's text is lost | both kept | both kept |
| Implementation risk | trivial | transformation functions for every pair of op types; easy to get subtly wrong (several published OT algorithms were later shown to diverge) | the data type must be proven to converge |
| Cost | none | none | tombstones: deleted characters are kept forever |

## Decision

A small operation-based CRDT, written by hand in `src/shared/crdt.ts` (about 200 lines):

- **Shape properties are last-writer-wins registers, per field, not per shape.** Each op carries a Lamport timestamp; the later timestamp wins, the client id breaks ties. If Alice moves a shape while Bob recolours it, both changes survive because they touch different fields. If both move it, one position wins, the same one on every screen.
- **Delete wins.** Once any client deletes a shape it stays deleted, even if someone else moved it concurrently. A deleted shape that reappeared because someone nudged it at the same moment would be more surprising than one that stays gone.
- **Note text is an RGA** (Replicated Growable Array, Roh et al. 2011). Every character has a unique id and remembers the character it was typed after. Concurrent inserts at the same spot are ordered by timestamp, newest first, and a run typed by one person stays together. Deleted characters become tombstones so later inserts can still find their anchor.
- **Every op is idempotent and order-independent.** An insert whose anchor has not arrived yet waits in a buffer; a delete of a character not seen yet is remembered. This is what makes dropped, duplicated and reordered messages harmless.

### Why not Yjs or Automerge

Both are excellent and either would be the right call for a product team. This is a portfolio project whose point is to show the merge problem understood from the inside, and the data model is small enough (one map type, one sequence type) that a hand-written CRDT stays readable. To make up for not using a battle-tested library, convergence is not assumed: `test/convergence.test.ts` runs thousands of simulated sessions with a hostile network and checks every replica against a from-scratch replay (see [docs/convergence.md](../convergence.md)). Swapping in Yjs later would mean replacing `crdt.ts` and the op format; the sync protocol, server and storage would not change.

## Consequences

- Tombstones and the op log grow without bound. Each board is capped (8 MB or 200,000 ops) and becomes read-only past that, which is a fine limit for a whiteboard; a real product would add snapshot compaction once every client has acknowledged a point in the log.
- Per-field LWW means a concurrent move by two people picks one winner rather than averaging.
- RGA preserves convergence, not intent: two people typing in the middle of the same word concurrently get both words, in an order neither of them chose. That is the known limit of every sequence CRDT and OT alike.
- The server never needs to understand an op beyond validating its shape, so it stays a fast, dumb relay (ADR 0002).
