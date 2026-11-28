# ADR 0002: The server is an ordered relay with a memory, not a merger and not optional

**Status:** accepted

## Context

A CRDT lets peers merge without a coordinator, so in principle the clients could talk peer to peer (WebRTC) and skip the server. In practice a whiteboard link is opened by people at different times: someone who joins tomorrow needs the board as it is, from somewhere, even if nobody else is online. And a client returning from an hour offline needs exactly the edits it missed, not the whole history again.

## Decision

The server keeps one append-only op log per board and enforces one invariant: **each client's ops are stored in sequence order with no gaps and no duplicates.** Every op carries `(client, seq)`; the server accepts op `seq` from a client only if it has stored `seq - 1`. Duplicates are skipped; an op past a gap stops the batch and the ack tells the client where to resume.

That invariant makes a version vector (for each client, the highest seq stored) a complete description of what a replica has. Sync is then three messages:

1. On connect a client sends `hello` with its version vector.
2. The server replies `welcome` with exactly the stored ops the vector lacks, in storage order (so you never receive an edit before the shape it edits, though the CRDT would cope), and an `ack` of how many of the client's own ops it holds.
3. The client resends its own ops past the ack.

After that, new ops are forwarded to everyone on the board as they are stored, and acked to their sender. A client keeps every unacked op (in memory and localStorage) and resends on reconnect, or after three seconds without ack progress, so a dropped message, a rate-limited batch or a server restart never loses an edit.

The server does not merge or even materialise the board. It validates op shape and size, stores, forwards.

## Consequences

- The server's work per op is one validation, one SQLite insert and N socket writes. No CRDT code runs on the server's hot path.
- Clients can be offline indefinitely. Tested by `test/server.test.ts` over real sockets and by the Playwright test with two browsers.
- The in-order rule means a client's own ops are a single stream; one malformed op blocks that client's later ops until fixed. Clients only produce ops through code that passes validation, so in practice this means a bug, which surfaces as an error message rather than silent divergence.
- Everything in `src/server/hub.ts` is pure (no sockets, no database), so the convergence test runs the exact production server logic against simulated networks.
