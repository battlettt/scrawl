# scrawl

**A live multiplayer whiteboard that keeps working when your Wi-Fi drops.**

Open a board, send the link, and everyone draws on the same canvas at once: freehand pens, rectangles, ellipses, lines and sticky notes, with each person's cursor and name moving live. If your connection drops, nothing stops. You keep drawing and typing, your edits wait on your device (even if you close the tab), and when you are back they merge with everyone else's so that every screen ends up showing the same board with nobody's work lost.

**Live:** https://scrawl-ezon.onrender.com (free tier: the first visit after a quiet spell takes about a minute to wake the server)

| | |
|---|---|
| **Converges** | 2,000 randomly generated sessions, up to 8 people each, on a simulated network that dropped 16,981 messages, duplicated 11,648, reordered 26,517 and cut 3,113 connections. All 431,820 edits ended up on every screen, identical, with none lost. ([how](docs/convergence.md)) |
| **Catches bugs** | Breaking the merge on purpose (three different ways) fails the convergence test on its first or second generated session. |
| **Under load** | 500 people drawing at once on 50 boards: median 6 ms from an edit to it being stored and on everyone else's screen, p95 200 ms, every one of 3,007 sessions joined. Batching cursor moves cut the 1,000-person p95 from 750 ms to 333 ms. ([numbers](docs/load-test.md)) |
| **Two real browsers** | Playwright drives two separate browsers drawing at the same moment, one losing Wi-Fi mid-edit, and an offline tab reloaded with no network. |
| **No sign-up** | Shareable links, with size and rate caps so an open link cannot be used to flood the server. ([limits](docs/adr/0004-abuse-limits-without-accounts.md)) |

## The hard problem

Two people edit the same thing at the same moment. Each sees their own edit instantly (waiting for a server round trip on every pen stroke would feel broken), so for a moment their screens disagree. Then each receives the other's edit. Both screens must now apply the same pair of edits, in different orders, and land on the same result.

It gets worse with a flaky connection. Someone offline for ten minutes comes back with forty edits made against a board that has since changed under them. Messages can be lost, sent twice, or arrive late.

The usual shortcut, "newest save wins", throws away whoever saved second. If two people type into one sticky note, one of them loses their sentence.

## How scrawl solves it

```mermaid
flowchart LR
    subgraph Browser A
      UA[canvas UI] --> RA[Replica<br/>CRDT doc + unacked edits]
      RA <--> LA[(localStorage)]
    end
    subgraph Browser B
      UB[canvas UI] --> RB[Replica]
      RB <--> LB[(localStorage)]
    end
    RA <-->|WebSocket| H[Hub<br/>validate, order, forward]
    RB <-->|WebSocket| H
    H <--> DB[(SQLite op log)]
```

1. **Every edit is a small operation**, like "set shape 7's x to 120" or "insert `hi` after character c.12.3". It is applied on your screen immediately.
2. **The operations are designed to merge in any order** (a CRDT, conflict-free replicated data type, written by hand in [`src/shared/crdt.ts`](src/shared/crdt.ts)):
   - Each shape property is its own *last-writer-wins register*. If you move a shape while I recolour it, both happen. If we both move it, the later move wins, decided by a Lamport clock with the client id as tie-breaker, so every screen picks the same winner.
   - Deleting wins: a shape someone deleted stays deleted even if someone else was dragging it.
   - Sticky note text uses an *RGA* sequence: every character has a permanent id and remembers what it was typed after. Two people typing in the same spot both keep their words, in the same order on every screen.
   - Ops that arrive early (an insert after a character not seen yet) wait in a buffer. Duplicates are ignored.
3. **The server is a relay with a memory** ([`src/server/hub.ts`](src/server/hub.ts)). It never merges anything. It checks each operation, stores it in order (each client numbers its edits 1, 2, 3, and the server never stores 5 before 4, or 4 twice), forwards it to everyone else on the board, and acknowledges it to the sender.
4. **Reconnecting is one message each way.** The client says "here is the last edit I have from each person" (a version vector). The server sends exactly what is missing and says how many of the client's own edits it already holds. The client resends the rest.
5. **Offline edits survive the tab closing.** Unacknowledged edits live in localStorage, and a service worker caches the app so a board can be reopened with no network at all.

Why a hand-written CRDT and not operational transform or a library like Yjs: [ADR 0001](docs/adr/0001-crdt-not-ot-or-last-write-wins.md).

## Each part, and the tool behind it

| Part | Tool | What it does here |
|---|---|---|
| Frontend | **React 19 + Canvas 2D**, built with **Vite** | Toolbar, presence and status in React; the board itself is painted on a canvas each animation frame, so a busy board never re-renders the React tree. |
| Live connection | **WebSockets** (`ws` on the server, the browser's own client) | One socket per tab. Reconnects with exponential backoff and jitter; pings every 25 s drop half-open sockets from sleeping phones. |
| Merging | **Hand-written CRDT** (TypeScript) | LWW registers for shape fields, RGA for note text. Shared by browser, server tests and simulator. |
| Server | **Node 24**, run directly from TypeScript (Node's built-in type stripping, no build step) | HTTP for the app and `/healthz`, WebSockets on `/ws`. |
| Storage | **SQLite** via Node's built-in `node:sqlite`, with numbered **SQL migrations** | An append-only op log per board, `UNIQUE (board, client, seq)` as a last line of defence against duplicates. ([ADR 0003](docs/adr/0003-sqlite-with-plain-sql-migrations.md)) |
| Offline | **localStorage** + a **service worker** + **Web Locks** | Unsent edits survive a reload; the app shell loads offline; Web Locks stop a duplicated tab from reusing the same client id. |
| Unit and property tests | **Vitest** + **fast-check** | CRDT rules, commutativity and idempotence, server ordering, every abuse limit, SQLite restart. |
| Convergence proof | **fast-check** driving a network simulator | Thousands of sessions with drops, duplicates, reordering and disconnects against the real server and client code. |
| Browser tests | **Playwright** | Two separate browsers drawing at once, live cursors, Wi-Fi drop mid-edit, reload while offline. |
| Load test | **k6** | Up to 1,000 simulated people drawing on many boards; measures save, broadcast and join latency. ([numbers](docs/load-test.md)) |
| CI | **GitHub Actions** | Typecheck, all tests with 2,000 fuzz sessions, Playwright three times over, and the load test on demand and weekly. |
| Hosting | **Render** (free web service) | One process serves the app and the WebSocket. |

## Abuse limits

Anyone with a link can edit, so the server caps what one connection, one address and one board can do: 256 KB per message, 120 edits a second per connection (with a burst allowance), 50 people per board, 20 sockets and 30 new boards an hour per address, 8 MB per board. Every op is checked against an allow-list of fields and value ranges, and text is only ever drawn on a canvas, never inserted as HTML. When a rate limit drops edits, the client resends them later, so slowing down never loses work. Full table: [ADR 0004](docs/adr/0004-abuse-limits-without-accounts.md).

## Bugs found while building it

- **The convergence test could hang instead of failing.** Sabotaging the server so it stored edits past a gap made clients resync forever. The simulator now has a message budget, so a broken build fails with "client 3 diverged" instead of a timed-out CI job. ([details](docs/convergence.md#a-bug-the-sabotage-found-in-the-test-itself))
- **Double-clicking a note to edit it created new notes.** With the note tool selected, each click of the double-click placed a fresh note on top. Found by the Wi-Fi drop Playwright test, whose "alice live" text vanished into a new note. The note tool now edits a note it lands on.
- **Double-clicking a note with the pen left two dots.** Each click was a zero-length stroke. Strokes without movement are now ignored, like tiny rectangles.
- **Behind a proxy, every user shared one rate limit.** All e2e browsers came from 127.0.0.1 and hit the 30-boards-an-hour cap mid-run, which is exactly what would happen to all real users behind Render's proxy. The server now reads the client address from a configured proxy header (`true-client-ip` on Render, checked against the live service's headers).
- **The note editor closed the instant it opened**: the canvas click that created the note then blurred it. Fixed by keeping focus on pointer down.
- **Cursor traffic swamped the server at 1,000 people.** The first load test hit a p95 save time of 750 ms because every cursor move went to every other person as its own frame, JSON-encoded once per recipient. Batching cursor moves every 50 ms and encoding each broadcast once brought it to 333 ms. ([load test](docs/load-test.md))
- **Default black ink was invisible in dark mode.** Default ink is now stored as a fixed value but drawn in the theme's ink colour, so a sketch made in light mode reads in dark mode too.

## Run it

```bash
npm install
npm run build && npm start          # http://localhost:8787
```

For development with hot reload, run `npm run dev:server` and `npm run dev:web` (Vite on :5173 proxies `/ws` to the server).

```bash
npm test                            # unit, server and 300 convergence sessions
npm run test:fuzz                   # 2,000 convergence sessions
npm run e2e                         # Playwright, two browsers
k6 run -e HOST=localhost:8787 -e PEAK=200 -e HOLD=20s load/ws.js
```

Server settings (environment variables): `PORT` (8787), `DB_PATH` (`scrawl.db`), `CLIENT_IP_HEADER` (unset; set only behind a proxy that writes it).

## Honest limits

- **Storage on the free host is temporary.** Render's free disk is wiped on redeploy, so boards there survive reconnects and the server sleeping but not a new release. A paid disk or a hosted Postgres behind the same `OpStore` interface fixes it.
- **One server process.** Fine for this scale ([load test](docs/load-test.md)); more would need a shared database and a pub/sub channel between servers.
- **History only grows.** Deleted shapes and characters stay in the log as tombstones. Boards are capped and go read-only when full; a real product would compact a snapshot once every client has caught up.
- **No undo yet**, and no zoom-to-fit or export.
- **Merging keeps everyone's work, not everyone's intent.** Two people typing in the middle of the same word get both words, in an order neither picked. That is true of every merge algorithm.

## Repo map

```
src/shared/crdt.ts       the CRDT (LWW fields + RGA text)
src/shared/replica.ts    a client's copy + exactly-once delivery bookkeeping
src/shared/protocol.ts   wire messages and every limit
src/shared/validate.ts   allow-list checks on everything a client sends
src/server/hub.ts        server logic, no I/O (shared with the simulator)
src/server/db.ts         SQLite store + migration runner
src/server/index.ts      HTTP + WebSocket wiring
src/web/                 React app, canvas painting, connection handling
test/sim.ts              the hostile-network simulator
e2e/                     Playwright, two browsers
load/ws.js               k6 load test
docs/adr/                design decisions
```

MIT licensed.
