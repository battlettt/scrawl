# ADR 0003: SQLite through node:sqlite with numbered SQL migrations

**Status:** accepted

## Context

The data is an append-only log per board: insert, and read "everything for this board after these sequence numbers". No joins worth the name, no reporting queries. The service is one Node process on a free host.

Options: Postgres with an ORM (Prisma, Drizzle), SQLite with an ORM, SQLite with plain SQL.

## Decision

SQLite, using the driver built into Node (`node:sqlite`, no native module to compile), WAL mode, and a 40-line migration runner in `src/server/db.ts`: files named `NNNN_description.sql` in `src/server/migrations/` run once each, in order, inside a transaction, and are recorded in `schema_migrations`. The second migration (`0002_last_active.sql`) exists to prove the runner handles an upgrade of an existing database, and `test/server.test.ts` checks both apply in order and survive a restart.

The `ops` table has `UNIQUE (board, client, seq)`, so even if the in-memory ordering checks were wrong, the database would refuse a duplicate rather than store it.

## Consequences

- One process, one file, zero network hops to the database: storing an op is a local insert. Measured numbers are in [docs/load-test.md](../load-test.md).
- No ORM: the queries are four prepared statements, readable in one screen. An ORM would add a build step and a dependency for no reduction in code here.
- One writer process. Scaling past one server means moving to Postgres (the `OpStore` interface in `hub.ts` is the seam) and adding a pub/sub layer so servers forward each other's ops. Not needed at this size.
- On Render's free tier the disk is ephemeral: boards survive reconnects and the service sleeping, but not a redeploy. Stated plainly in the README; a paid disk or a hosted Postgres removes it.
