# Proving it converges

The claim: however messages are lost, duplicated, delayed or reordered, and however long anyone is offline, once everyone is back online every screen shows the same board, and that board contains every edit anyone made.

A unit test with three hand-picked edits cannot show that. So the test builds a whole deployment in one process and attacks it.

## The simulator (`test/sim.ts`)

- The **real server logic** (`Hub` from `src/server/hub.ts`, with an in-memory store instead of SQLite).
- **2 to 8 real clients** (`Replica` from `src/shared/replica.ts`, the same class the browser uses).
- A **fake network** between each client and the server, with a queue per direction. On every delivery it may:
  - **drop** the message (up to 30% of the time),
  - **duplicate** it (up to 20%),
  - **deliver a random queued message** instead of the oldest, so messages arrive out of order (up to 50%),
  - **cut the connection** (up to 5% per step), losing everything in flight. The client keeps editing while cut off, then reconnects later.
- **Random edits**: create shapes of all five kinds, move them, recolour them, change their stacking order, delete them, type into sticky notes at random positions, delete runs of characters. Edits target whatever that client currently sees, so they really do collide: two clients typing into the same note, one deleting a shape another is moving, someone typing after a character someone else deleted.

After 50 to 1,500 random steps the network heals: everyone reconnects, messages flow in order with no loss, and the clients resync.

## What is asserted

1. **Every client's board is byte-identical.** The comparison is on a canonical dump of the full internal state, including deleted characters and every field's value, not just what is drawn.
2. **That board equals a fresh replay of every edit ever made, applied in a random order to an empty document.** This is the "nobody's work was lost" check: if any client's edit had been dropped for good, the replay would contain it and the clients would not.
3. **The server stored each edit exactly once**, and no client has unacknowledged edits left.

fast-check generates the network conditions (client count, steps, loss, duplication, reorder, flapping rates) and a seed for the simulator, so a failure shrinks to the smallest failing setup and replays exactly from its seed.

A separate property test (`test/crdt.test.ts`) checks the CRDT alone: any set of concurrent edits gives the same state applied forwards, backwards, and backwards again with every edit duplicated.

## Results

From the CI run on the first push (`FUZZ_RUNS=2000`, GitHub Actions `ubuntu-latest`):

| | |
|---|---|
| Random sessions | **2,000, all converged** |
| Clients simulated | 9,769 (up to 8 per session) |
| Edits made | 431,820 |
| Messages delivered during the chaos phase | 774,346 |
| Messages dropped | 16,981 |
| Messages duplicated | 11,648 |
| Messages delivered out of order | 26,517 |
| Connections cut | 3,113 |
| Edits made while offline | 16,589 |
| Wall time | 3.6 s |

Locally the default run is 300 sessions (`npm test`); `npm run test:fuzz` runs 2,000.

## Does the test actually catch bugs?

A test that always passes proves nothing, so each of these was broken on purpose and the test run again (300 sessions):

| Sabotage | Result |
|---|---|
| RGA inserts ignore newer siblings (always insert right after the anchor) | **caught** on the first generated session: client 0 diverged |
| Last-writer-wins ties not broken by client id (equal timestamps keep whichever arrived first) | **caught** on the first session |
| Server stores ops past a gap in a client's sequence | **caught** on the second session, after first exposing a test bug (below) |
| Client never asks to resync when it sees a gap | not caught, correctly: the client still recovers at the next reconnect or resend timer. The flag only makes recovery faster, so this is a latency property, not a correctness one. |

### A bug the sabotage found in the test itself

The first time the server's gap check was removed, the test did not fail. It hung. With gaps stored, a client's version vector could never catch up, so it asked to resync, got the same incomplete answer, and asked again forever. The heal phase now has a message budget of two million deliveries (healthy sessions use a few thousand); a broken build runs out of budget, and the convergence assertion reports which client diverged. Before that fix, the only symptom of this class of bug would have been a CI job timing out.

## What this does not prove

- It does not check *intent*. Two people typing in the middle of the same word get both words, in an order neither chose. That is true of every merge algorithm.
- The network model is message-level. Real WebSockets run over TCP, which never reorders or duplicates within one connection; the simulator does both anyway, which is strictly harsher. The browser-to-server path is covered separately by `test/server.test.ts` (real sockets, real SQLite) and the Playwright tests (two real browsers).
- Bounded sizes: at most 8 clients and about 500 edits per session. Bugs that need a larger state to appear would be missed; the run count is cheap to raise.
