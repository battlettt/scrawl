// Glue between a Replica and the outside world in the browser: one WebSocket,
// reconnect with backoff, resend of unacked edits, and localStorage so edits
// made offline survive closing the tab.

import type { OpBody } from '../shared/crdt.ts';
import type { ClientMsg, Peer, ServerMsg } from '../shared/protocol.ts';
import { Replica, type ReplicaState } from '../shared/replica.ts';

export type Status = 'connecting' | 'live' | 'offline';

export interface ConnState {
  status: Status;
  peers: Peer[];
  pending: number;
  error: string | null;
  /** user pressed "simulate Wi-Fi drop" */
  forcedOffline: boolean;
}

const storeKey = (board: string, client: string) => `scrawl:${board}:${client}`;

export class Connection {
  readonly replica: Replica;
  readonly board: string;
  private readonly me: { name: string; color: string };
  private ws: WebSocket | null = null;
  private retries = 0;
  private retryTimer: number | undefined;
  private outQueue: ClientMsg[] = [];
  private flushScheduled = false;
  private saveTimer: number | undefined;
  private lastCursor = 0;
  private lastAckSeen = 0;
  private stopped = false;
  private readonly peers = new Map<string, Peer>();
  private readonly listeners = new Set<() => void>();
  state: ConnState = { status: 'connecting', peers: [], pending: 0, error: null, forcedOffline: false };

  constructor(board: string, replica: Replica, me: { name: string; color: string }) {
    this.board = board;
    this.replica = replica;
    this.me = me;
  }

  static restore(board: string, client: string): Replica {
    try {
      const raw = localStorage.getItem(storeKey(board, client));
      if (raw) return Replica.load(JSON.parse(raw) as ReplicaState);
    } catch {
      /* corrupt or blocked storage: start clean, the server has everything acked */
    }
    return new Replica(client);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private update(patch: Partial<ConnState>) {
    this.state = { ...this.state, ...patch, pending: this.replica.pendingCount(), peers: [...this.peers.values()] };
    for (const fn of this.listeners) fn();
  }

  start() {
    window.addEventListener('online', this.onOnline);
    this.resendTimer = window.setInterval(() => this.resendIfStuck(), 3000);
    this.connect();
  }

  stop() {
    this.stopped = true;
    window.removeEventListener('online', this.onOnline);
    window.clearInterval(this.resendTimer);
    window.clearTimeout(this.retryTimer);
    this.ws?.close();
    this.saveNow();
  }

  private resendTimer: number | undefined;
  private onOnline = () => {
    if (!this.state.forcedOffline && this.state.status === 'offline') {
      window.clearTimeout(this.retryTimer);
      this.connect();
    }
  };

  /** The "my Wi-Fi dropped" switch in the toolbar, for demos and the Playwright test. */
  setForcedOffline(off: boolean) {
    this.update({ forcedOffline: off });
    if (off) {
      window.clearTimeout(this.retryTimer);
      this.ws?.close();
    } else {
      this.connect();
    }
  }

  private connect() {
    if (this.stopped || this.state.forcedOffline) return;
    this.update({ status: 'connecting' });
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.retries = 0;
      this.send(this.replica.hello(this.board, this.me));
    };
    ws.onmessage = (ev) => this.onMessage(JSON.parse(String(ev.data)) as ServerMsg);
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.peers.clear();
      this.update({ status: 'offline' });
      if (!this.stopped && !this.state.forcedOffline) {
        // exponential backoff with jitter, capped at 10 s
        const delay = Math.min(10_000, 400 * 2 ** this.retries) * (0.5 + Math.random() / 2);
        this.retries++;
        this.retryTimer = window.setTimeout(() => this.connect(), delay);
      }
    };
  }

  private onMessage(msg: ServerMsg) {
    switch (msg.t) {
      case 'welcome':
        this.peers.clear();
        for (const p of msg.peers) this.peers.set(p.client, p);
        this.update({ status: 'live', error: null });
        break;
      case 'presence':
        this.peers.set(msg.peer.client, msg.peer);
        break;
      case 'cursors':
        for (const p of msg.peers) this.peers.set(p.client, p);
        break;
      case 'leave':
        this.peers.delete(msg.client);
        break;
      case 'error':
        this.update({ error: msg.msg });
        break;
    }
    const replies = this.replica.receive(msg);
    for (const r of replies) this.send(r);
    if (this.replica.needsResync) this.send(this.replica.hello(this.board, this.me));
    if (msg.t === 'ops' || msg.t === 'welcome') this.scheduleSave();
    this.update({});
  }

  private send(msg: ClientMsg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  /** Make an edit. It shows up locally at once; the network catches up when it can. */
  edit(body: OpBody) {
    const op = this.replica.local(body);
    this.scheduleSave();
    if (this.state.status === 'live') {
      // coalesce edits made in the same tick into one message
      const last = this.outQueue.at(-1);
      if (last?.t === 'ops' && last.ops.length < 200) last.ops.push(op);
      else this.outQueue.push({ t: 'ops', ops: [op] });
      if (!this.flushScheduled) {
        this.flushScheduled = true;
        queueMicrotask(() => {
          this.flushScheduled = false;
          for (const m of this.outQueue.splice(0)) this.send(m);
        });
      }
    }
    this.update({});
    return op;
  }

  /** If the server has not acked for a while (rate limited, or a lost message), send everything unacked again. */
  private resendIfStuck() {
    if (this.state.status !== 'live' || this.replica.pendingCount() === 0) return;
    if (this.replica.ack === this.lastAckSeen) for (const m of this.replica.unacked()) this.send(m);
    this.lastAckSeen = this.replica.ack;
  }

  cursor(x: number, y: number) {
    const now = performance.now();
    if (now - this.lastCursor < 33) return;
    this.lastCursor = now;
    this.send({ t: 'cursor', x: Math.round(x), y: Math.round(y) });
  }

  private scheduleSave() {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => this.saveNow(), 250);
  }

  private saveNow() {
    try {
      localStorage.setItem(storeKey(this.board, this.replica.client), JSON.stringify(this.replica.save()));
    } catch {
      this.update({ error: 'This browser would not save edits locally. Stay online to keep them.' });
    }
  }
}
