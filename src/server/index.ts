// HTTP + WebSocket server. Serves the built React app from dist/ and speaks
// the protocol in src/shared/protocol.ts on /ws. All the logic lives in Hub.

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { LIMITS } from '../shared/protocol.ts';
import { parseClientMsg } from '../shared/validate.ts';
import { openDb, SqliteStore } from './db.ts';
import { Hub, type Conn } from './hub.ts';

const PORT = Number(process.env.PORT ?? 8787);
const DB_PATH = process.env.DB_PATH ?? 'scrawl.db';
const DIST = fileURLToPath(new URL('../../dist/', import.meta.url));
// Behind a proxy every socket comes from the proxy's address, which would put
// all users in one rate-limit bucket. CLIENT_IP_HEADER names the header the
// proxy sets to the real client address (only set it when such a proxy is in
// front, or clients could pick their own address).
const CLIENT_IP_HEADER = process.env.CLIENT_IP_HEADER?.toLowerCase();

const store = new SqliteStore(openDb(DB_PATH));
const hub = new Hub(store);
const started = Date.now();

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};

function clientIp(req: IncomingMessage): string {
  const v = CLIENT_IP_HEADER ? req.headers[CLIENT_IP_HEADER] : undefined;
  if (typeof v === 'string' && v.trim()) {
    // for X-Forwarded-For style lists, the proxy's own entry is the last one
    const parts = v.split(',');
    return parts[parts.length - 1].trim().slice(0, 64);
  }
  return req.socket.remoteAddress ?? 'unknown';
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, uptimeSeconds: Math.round((Date.now() - started) / 1000), ...hub.stats }));
    return;
  }
  // Single-page app: real files are served, every other path gets index.html.
  let file = normalize(join(DIST, decodeURIComponent(url.pathname)));
  if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  if (!existsSync(file)) {
    res.writeHead(503);
    res.end('Client not built. Run npm run build.');
    return;
  }
  const hashed = file.includes(`${'/assets/'}`);
  res.writeHead(200, {
    'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
    'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    ...SECURITY_HEADERS,
  });
  createReadStream(file).pipe(res);
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: LIMITS.maxFrameBytes });
let nextId = 1;

// A broadcast sends one message object to many sockets; encode it once.
const encoded = new WeakMap<object, string>();
const encode = (msg: object) => {
  let s = encoded.get(msg);
  if (s === undefined) encoded.set(msg, (s = JSON.stringify(msg)));
  return s;
};
setInterval(() => hub.flushCursors(), LIMITS.cursorFlushMs).unref();

wss.on('connection', (ws: WebSocket, req) => {
  if (process.env.DEBUG_IP === '1') {
    // used once to find which header the host's proxy puts the real client address in
    const h = req.headers;
    console.log('ip headers', JSON.stringify({ remote: req.socket.remoteAddress, xff: h['x-forwarded-for'], tci: h['true-client-ip'], cf: h['cf-connecting-ip'], xri: h['x-real-ip'] }));
  }
  const conn: Conn = {
    id: nextId++,
    ip: clientIp(req),
    send: (msg) => {
      if (ws.readyState === ws.OPEN) ws.send(encode(msg));
    },
  };
  if (!hub.open(conn)) {
    ws.close(1013, 'too many connections');
    return;
  }
  let alive = true;
  ws.on('pong', () => (alive = true));
  const ping = setInterval(() => {
    if (!alive) return ws.terminate(); // half-open socket (phone went to sleep): free its slot
    alive = false;
    ws.ping();
  }, 25_000);

  ws.on('message', (data, isBinary) => {
    if (isBinary) return ws.close(1003, 'text only');
    const msg = parseClientMsg(data.toString());
    if (!msg) {
      conn.send({ t: 'error', code: 'bad_request', msg: 'Unreadable message.' });
      return;
    }
    try {
      hub.handle(conn, msg);
    } catch (e) {
      console.error('handle failed', e);
      ws.close(1011, 'server error');
    }
  });
  ws.on('close', () => {
    clearInterval(ping);
    hub.close(conn);
  });
  ws.on('error', () => ws.terminate());
});

server.listen(PORT, () => console.log(`scrawl listening on :${PORT} (db ${DB_PATH})`));

const shutdown = () => {
  wss.close();
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
