# Load test

`load/ws.js` is a k6 script where each virtual user is one person: they open a socket, join a board shared with 9 others, draw (one edit every 500 ms) and move their cursor (10 times a second) for 20 to 40 seconds, then leave and a new person takes their place. The ramp goes to a quarter of the peak, half, the full peak, holds for 2 minutes, then ramps down.

The send time travels inside each edit, so every receiver can time it. Measured:

- **save**: send an edit until the server confirms it is stored in SQLite (`ack_ms`)
- **share**: send an edit until another person on the board receives it (`fanout_ms`)
- **join**: open a socket until the board's current state arrives (`join_ms`)

It runs in GitHub Actions ([`.github/workflows/load.yml`](../.github/workflows/load.yml)) on a standard `ubuntu-latest` runner (4 vCPUs), with the server and k6 on the same machine. A sampler reads the server's CPU time from `/proc` every 5 seconds.

## Results

| Peak people | Boards | Edits sent | Edits delivered | Save p50 / p95 | Share p50 / p95 | Join p50 / p95 | Joined | Server CPU (one core) |
|---|---|---|---|---|---|---|---|---|
| 500 | 50 | 166,601 | 725,382 | **6 ms / 200 ms** | 6 ms / 201 ms | 23 ms / 426 ms | 3,007 of 3,007 | 40 to 57% at peak |
| 1,000 (before fix) | 100 | 296,437 | 1,450,373 | 97 ms / 750 ms | 99 ms / 783 ms | 1.44 s / 3.55 s | 5,975 of 5,975 | not sampled correctly |
| 1,000 (after fix) | 100 | 318,922 | 1,463,022 | 57 ms / 333 ms | 57 ms / 335 ms | 339 ms / 1.53 s | 5,989 of 5,989 | 59 to 63% at peak |

Runs: [500](https://github.com/battlettt/scrawl/actions/runs/46109772947), [1,000 before](https://github.com/battlettt/scrawl/actions/runs/46109041975), [1,000 after](https://github.com/battlettt/scrawl/actions/runs/46109453005). Server memory peaked at 276 MB (500) and 288 MB (1,000).

The script's thresholds are p95 save under 250 ms and p95 share under 300 ms. **500 people pass; 1,000 people do not.** No one failed to join in any run.

## What the first run found

The first 1,000-person run had a p95 save time of 750 ms and sockets waiting up to 3 seconds to connect. Most of the traffic was cursor movement: each move from each person was sent to the 9 others as its own WebSocket frame (90 frames a second per person), and every broadcast was JSON-encoded once per recipient.

Two changes, in [`hub.ts`](../src/server/hub.ts) and [`index.ts`](../src/server/index.ts):

1. **Cursor moves are batched per board every 50 ms**: each person gets one frame with everyone's latest position instead of one frame per move. Frames received by the load generator fell from 8.24 million to 3.65 million for the same test.
2. **Broadcasts are encoded once**, not once per recipient.

Same test afterwards: p95 save 750 ms to 333 ms, p95 join 3.55 s to 1.53 s.

## Reading these numbers honestly

- At 1,000 people the server process used about 60% of one core, so it was not the bottleneck by itself. k6 runs 1,000 JavaScript virtual users parsing about 16,000 frames a second on the same 4-vCPU runner, and any delay in k6's own event loop is counted in the latency it reports. Putting k6 on a separate machine would separate the two; that has not been done, so the 1,000-person numbers are an upper bound on the server's latency, not a measurement of it.
- The server is one Node process with SQLite on local disk. Each edit is one small transaction in WAL mode.
- A handful of `server_errors` were counted (6 at 500 people, 24 at 1,000, out of thousands of sessions). The k6 summary export does not keep the error code tag, so which kind they were is not recorded.
- The live demo on Render's free tier has far less CPU than this runner. These numbers describe the code, not the free deployment.
