# ADR 0004: Abuse limits for a board anyone with the link can edit

**Status:** accepted

## Context

Boards have no accounts: the URL is the invitation. That is the point (no sign-up friction), but it means anyone can open sockets, create boards, and send edits, and the server stores everything forever.

## Decision

Every limit lives in one object, `LIMITS` in `src/shared/protocol.ts`, used by server, client and tests.

| Limit | Value | Enforced by | What happens |
|---|---|---|---|
| WebSocket frame size | 256 KB | `ws` `maxPayload` | socket closed with 1009 |
| Ops per message | 500 | message parser | message rejected |
| Edit rate per socket | 120/s sustained, 1,500 burst | token bucket | batch dropped with `rate_limited`; the client resends later, so nothing is lost |
| Cursor updates per socket | 30/s | token bucket | extras dropped silently |
| Board size | 8 MB or 200,000 ops | hub, from stored totals | board becomes read-only with a clear message |
| People per board | 50 | hub | `room_full` |
| Sockets per address | 20 | hub | socket closed |
| New boards per address | 30 per hour | hub | `rate_limited` |
| Stroke points, note insert, deletes per op | 4,000 / 2,000 chars / 4,000 ids | validator | op rejected |
| Field allow-list | type, x, y, w, h, z, color, width, pts | validator | op rejected |

Validation is an allow-list: unknown fields, non-finite numbers, colours that are not `#rrggbb`, and ops claiming another client's id are rejected before storage. Text is drawn on a canvas and never inserted as HTML, so a note containing markup is just text. The page sends a strict Content-Security-Policy.

Board ids are 12 random characters from a 57-character alphabet (about 70 bits), so boards cannot be found by guessing.

Behind a proxy every socket appears to come from the proxy. `CLIENT_IP_HEADER` names the header the host sets to the real client address; it must only be set when such a proxy is in front, or clients could choose their own address.

## Consequences

- A determined attacker with many addresses can still fill disk with many boards. A real product would add idle-board expiry (the `last_active` column is there for it) and a global storage cap.
- The rate limit drops rather than queues: queuing would let a flood hold server memory. Because clients resend unacked ops, dropping is safe; `test/hub.test.ts` checks a flooded client's ops are all accepted once it slows down.
