// Wire protocol between a browser and the server. JSON over one WebSocket per board.
//
//   client -> server   hello   { board, client, vv, name, color }   "here is what I already have"
//   server -> client   welcome { ops, ack }                       "here is what you are missing; I hold your ops up to ack"
//   client -> server   ops     { ops }                            new local edits (or a resend of unacked ones)
//   server -> client   ack     { s }                              "I have stored your ops up to s"
//   server -> client   ops     { ops }                            somebody else's edits
//   both ways          cursor / presence / leave                  live cursors, never stored
//   server -> client   error   { code, msg }                      limits hit, bad input
//
// `vv` is a version vector: for each client, the highest sequence number this
// side has applied with no gaps before it.

import type { Op } from './crdt.ts';

export type VersionVector = Record<string, number>;

export type ClientMsg =
  | { t: 'hello'; board: string; client: string; vv: VersionVector; name?: string; color?: string }
  | { t: 'ops'; ops: Op[] }
  | { t: 'cursor'; x: number; y: number };

export type ServerMsg =
  | { t: 'welcome'; ops: Op[]; ack: number; peers: Peer[] }
  | { t: 'ack'; s: number }
  | { t: 'ops'; ops: Op[] }
  | { t: 'presence'; peer: Peer }
  /** cursor moves batched per board, sent at most every LIMITS.cursorFlushMs */
  | { t: 'cursors'; peers: Peer[] }
  | { t: 'leave'; client: string }
  | { t: 'error'; code: ErrorCode; msg: string };

export interface Peer {
  client: string;
  name: string;
  color: string;
  x?: number;
  y?: number;
}

export type ErrorCode = 'bad_request' | 'rate_limited' | 'board_full' | 'room_full' | 'too_many_connections';

/** Abuse limits. One place, so the README, server, client and tests agree. */
export const LIMITS = {
  /** largest single WebSocket frame the server accepts */
  maxFrameBytes: 256 * 1024,
  /** ops per message */
  maxOpsPerMessage: 500,
  /** sustained ops per second per connection, and the burst allowance on top */
  opsPerSecond: 120,
  opsBurst: 1500,
  /** cursor updates per second per connection (extras are dropped silently) */
  cursorsPerSecond: 30,
  /** how often the server sends batched cursor positions to each board */
  cursorFlushMs: 50,
  /** total stored bytes and ops per board; past this the board becomes read-only */
  maxBoardBytes: 8 * 1024 * 1024,
  maxBoardOps: 200_000,
  /** simultaneous sockets per board and per IP address */
  maxPeersPerBoard: 50,
  maxSocketsPerIp: 20,
  /** new boards an IP may create per hour */
  newBoardsPerIpPerHour: 30,
  /** shape and op size caps */
  maxStrokePoints: 4000,
  maxInsertChars: 2000,
  maxNoteChars: 4000,
  maxRemoveIds: 4000,
  maxCoord: 1_000_000,
} as const;

export const BOARD_ID = /^[A-Za-z0-9_-]{8,32}$/;
export const CLIENT_ID = /^[A-Za-z0-9_-]{6,24}$/;
