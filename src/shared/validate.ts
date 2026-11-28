// Server-side checks on everything a client sends. Anything that fails is
// rejected before it is stored or forwarded, so one bad client cannot put a
// board into a state other clients cannot render.

import type { Op } from './crdt.ts';
import { CLIENT_ID, LIMITS, type ClientMsg } from './protocol.ts';

const SHAPE_ID = /^[A-Za-z0-9_-]{6,24}:\d{1,12}$/;
const CHAR_ID = /^[A-Za-z0-9_-]{6,24}\.\d{1,12}\.\d{1,5}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const TYPES = new Set(['pen', 'rect', 'ellipse', 'line', 'note']);

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const isCoord = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= LIMITS.maxCoord;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Allowed fields on a shape and what each may hold. */
const FIELD_CHECKS: Record<string, (v: unknown) => boolean> = {
  type: (v) => typeof v === 'string' && TYPES.has(v),
  x: isCoord,
  y: isCoord,
  w: isCoord,
  h: isCoord,
  z: isCoord,
  color: (v) => typeof v === 'string' && COLOR.test(v),
  width: (v) => typeof v === 'number' && v >= 0.5 && v <= 64,
  // freehand points, flattened [x0, y0, x1, y1, ...] relative to (x, y)
  pts: (v) =>
    Array.isArray(v) && v.length % 2 === 0 && v.length <= LIMITS.maxStrokePoints * 2 && v.every(isCoord),
};

export function validateOp(op: unknown, client: string): op is Op {
  if (!isObj(op)) return false;
  if (op.c !== client || !isInt(op.s, 1, 1e12) || !isInt(op.l, 1, 2 ** 48)) return false;
  if (typeof op.sh !== 'string' || !SHAPE_ID.test(op.sh)) return false;
  switch (op.k) {
    case 'set': {
      const f = op.f;
      if (!isObj(f)) return false;
      const keys = Object.keys(f);
      if (keys.length === 0 || keys.length > 12) return false;
      return keys.every((k) => Object.hasOwn(FIELD_CHECKS, k) && FIELD_CHECKS[k](f[k]));
    }
    case 'del':
      return Object.keys(op).length === 5;
    case 'ins':
      return (
        typeof op.t === 'string' &&
        op.t.length >= 1 &&
        op.t.length <= LIMITS.maxInsertChars &&
        (op.after === null || (typeof op.after === 'string' && CHAR_ID.test(op.after)))
      );
    case 'rm':
      return (
        Array.isArray(op.ids) &&
        op.ids.length >= 1 &&
        op.ids.length <= LIMITS.maxRemoveIds &&
        op.ids.every((id) => typeof id === 'string' && CHAR_ID.test(id))
      );
    default:
      return false;
  }
}

export function parseClientMsg(raw: string): ClientMsg | null {
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(m)) return null;
  switch (m.t) {
    case 'hello':
      if (typeof m.board !== 'string' || typeof m.client !== 'string' || !CLIENT_ID.test(m.client)) return null;
      if (!isObj(m.vv) || Object.keys(m.vv).length > 10_000) return null;
      for (const [k, v] of Object.entries(m.vv)) if (!CLIENT_ID.test(k) || !isInt(v, 0, 1e12)) return null;
      if (m.name !== undefined && (typeof m.name !== 'string' || m.name.length > 40)) return null;
      if (m.color !== undefined && (typeof m.color !== 'string' || !COLOR.test(m.color))) return null;
      return m as ClientMsg;
    case 'ops':
      if (!Array.isArray(m.ops) || m.ops.length > LIMITS.maxOpsPerMessage) return null;
      return m as ClientMsg;
    case 'cursor':
      if (!isCoord(m.x) || !isCoord(m.y)) return null;
      return m as ClientMsg;
    default:
      return null;
  }
}
