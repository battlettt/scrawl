// k6 load test: many people drawing on many boards at once.
//
// Each virtual user (VU) is one person: opens a socket, joins a board shared
// with PEERS_PER_BOARD - 1 others, then draws (one op every 500 ms) and moves
// their cursor (10 times a second) until the stage ends. We measure:
//   ack_ms        send an edit -> server confirms it is stored in SQLite
//   fanout_ms     send an edit -> another person on the board receives it
//   join_ms       open socket -> welcome (board state) received
//
// The send time travels inside the op itself (in its y field, as ms mod 1e6),
// so every receiver can time it. k6 runs all VUs in one process with one
// clock, so the numbers are comparable.
//
//   k6 run -e HOST=localhost:8787 load/ws.js
//   k6 run -e HOST=localhost:8787 -e PEAK=200 -e HOLD=20s load/ws.js   (quick)

import { WebSocket } from 'k6/websockets';
import { Trend, Counter, Rate } from 'k6/metrics';
import { setTimeout, setInterval, clearInterval } from 'k6/timers';

const HOST = __ENV.HOST || 'localhost:8787';
const PROTO = __ENV.TLS ? 'wss' : 'ws';
const PEERS = Number(__ENV.PEERS_PER_BOARD || 10);
const PEAK = Number(__ENV.PEAK || 1000);
const HOLD = __ENV.HOLD || '2m';
const RUN = __ENV.RUN_ID || String(Date.now() % 1e8);

const ack = new Trend('ack_ms', true);
const fanout = new Trend('fanout_ms', true);
const join = new Trend('join_ms', true);
const opsSent = new Counter('ops_sent');
const opsRecv = new Counter('ops_received');
const errors = new Counter('server_errors');
const joined = new Rate('joined');

export const options = {
  scenarios: {
    drawing: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '30s', target: Math.round(PEAK / 4) },
        { duration: '30s', target: Math.round(PEAK / 2) },
        { duration: '30s', target: PEAK },
        { duration: HOLD, target: PEAK },
        { duration: '15s', target: 0 },
      ],
      gracefulRampDown: '5s',
      gracefulStop: '5s',
    },
  },
  thresholds: {
    joined: ['rate>0.99'],
    ack_ms: ['p(95)<250'],
    fanout_ms: ['p(95)<300'],
  },
};

const now6 = () => Date.now() % 1e6;
const since = (t) => (now6() - t + 1e6) % 1e6;
const id = (n) => `${RUN}v${n}`.slice(-20).padStart(8, 'k');

export default function () {
  const vu = __VU;
  const client = id(vu) + 'i' + __ITER;
  const board = `load${RUN}b${Math.floor((vu - 1) / PEERS)}`;
  const ws = new WebSocket(`${PROTO}://${HOST}/ws`, null, {
    headers: { 'x-test-client-ip': `10.${(vu >> 16) & 255}.${(vu >> 8) & 255}.${vu & 255}` },
  });
  const opened = Date.now();
  const sentAt = new Map();
  let seq = 0;
  let lamport = 1;
  let welcomed = false;
  let drawTimer;
  let cursorTimer;

  const draw = () => {
    seq += 1;
    lamport += 1;
    const op = { k: 'set', sh: `${client}:${seq}`, f: { type: 'rect', x: vu % 1000, y: now6(), w: 40, h: 30, color: '#3e63dd' }, c: client, s: seq, l: lamport };
    sentAt.set(seq, Date.now());
    ws.send(JSON.stringify({ t: 'ops', ops: [op] }));
    opsSent.add(1);
  };

  ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', board, client, vv: {}, name: `vu${vu}` }));
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.t === 'welcome') {
      welcomed = true;
      joined.add(1);
      join.add(Date.now() - opened);
      for (const op of m.ops) lamport = Math.max(lamport, op.l);
      drawTimer = setInterval(draw, 500);
      cursorTimer = setInterval(() => ws.send(JSON.stringify({ t: 'cursor', x: Math.random() * 1000, y: Math.random() * 1000 })), 100);
    } else if (m.t === 'ack') {
      const t = sentAt.get(m.s);
      if (t) {
        ack.add(Date.now() - t);
        for (const k of sentAt.keys()) if (k <= m.s) sentAt.delete(k);
      }
    } else if (m.t === 'ops') {
      for (const op of m.ops) {
        lamport = Math.max(lamport, op.l);
        if (op.k === 'set' && typeof op.f.y === 'number') fanout.add(since(op.f.y));
        opsRecv.add(1);
      }
    } else if (m.t === 'error') {
      errors.add(1, { code: m.code });
    }
  };
  ws.onerror = () => errors.add(1, { code: 'socket' });

  // each iteration is one person staying for 20 to 40 seconds, then leaving (a new one joins)
  setTimeout(() => {
    if (!welcomed) joined.add(0);
    clearInterval(drawTimer);
    clearInterval(cursorTimer);
    ws.close();
  }, 20000 + Math.random() * 20000);
}
