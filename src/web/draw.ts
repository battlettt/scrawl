// Canvas painting and hit testing. World coordinates are board pixels;
// the camera maps them to the screen.

import type { Doc, ShapeState } from '../shared/crdt.ts';
import type { Peer } from '../shared/protocol.ts';

export interface Camera {
  x: number;
  y: number;
  scale: number;
}

/** The default ink is stored as near-black but drawn in the theme's ink, so it stays visible in dark mode. */
export const DEFAULT_INK = '#1f2328';
const inkOf = (color: string, theme: Theme) => (color === DEFAULT_INK ? theme.ink : color);

export interface Draft {
  type: 'pen' | 'rect' | 'ellipse' | 'line';
  color: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  pts: number[];
}

export const toWorld = (cam: Camera, sx: number, sy: number) => ({ x: sx / cam.scale + cam.x, y: sy / cam.scale + cam.y });

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function bounds(doc: Doc, s: ShapeState): Box {
  const x = Number(doc.get(s, 'x') ?? 0);
  const y = Number(doc.get(s, 'y') ?? 0);
  const w = Number(doc.get(s, 'w') ?? 0);
  const h = Number(doc.get(s, 'h') ?? 0);
  return { x: Math.min(x, x + w), y: Math.min(y, y + h), w: Math.abs(w), h: Math.abs(h) };
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax;
  const dy = by - ay;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Topmost visible shape under a world point. */
export function hitTest(doc: Doc, x: number, y: number, slop: number): ShapeState | null {
  const shapes = doc.visibleShapes();
  for (let i = shapes.length - 1; i >= 0; i--) {
    const s = shapes[i];
    const type = doc.get(s, 'type');
    const sx = Number(doc.get(s, 'x') ?? 0);
    const sy = Number(doc.get(s, 'y') ?? 0);
    if (type === 'line') {
      if (distToSegment(x, y, sx, sy, sx + Number(doc.get(s, 'w') ?? 0), sy + Number(doc.get(s, 'h') ?? 0)) <= slop) return s;
      continue;
    }
    if (type === 'pen') {
      const pts = (doc.get(s, 'pts') as number[] | undefined) ?? [];
      for (let k = 2; k < pts.length; k += 2) {
        if (distToSegment(x, y, sx + pts[k - 2], sy + pts[k - 1], sx + pts[k], sy + pts[k + 1]) <= slop) return s;
      }
      continue;
    }
    const b = bounds(doc, s);
    if (x >= b.x - slop && x <= b.x + b.w + slop && y >= b.y - slop && y <= b.y + b.h + slop) return s;
  }
  return null;
}

export interface Theme {
  bg: string;
  dot: string;
  ink: string;
  select: string;
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/(\s+)/)) {
      if (ctx.measureText(line + word).width > width && line.trim()) {
        out.push(line);
        line = word.trimStart();
      } else line += word;
    }
    out.push(line);
  }
  return out;
}

export function paint(
  ctx: CanvasRenderingContext2D,
  doc: Doc,
  cam: Camera,
  view: { w: number; h: number },
  theme: Theme,
  opts: { selected: string | null; editing: string | null; draft: Draft | null; peers: Peer[]; myClient: string },
) {
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, view.w, view.h);

  // dot grid
  const step = 24 * cam.scale;
  if (step > 6) {
    ctx.fillStyle = theme.dot;
    const ox = -((cam.x * cam.scale) % step);
    const oy = -((cam.y * cam.scale) % step);
    for (let x = ox; x < view.w; x += step) for (let y = oy; y < view.h; y += step) ctx.fillRect(x, y, 1.5, 1.5);
  }

  ctx.setTransform(dpr * cam.scale, 0, 0, dpr * cam.scale, -cam.x * cam.scale * dpr, -cam.y * cam.scale * dpr);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (const s of doc.visibleShapes()) {
    const type = doc.get(s, 'type');
    const color = String(doc.get(s, 'color') ?? DEFAULT_INK);
    const x = Number(doc.get(s, 'x') ?? 0);
    const y = Number(doc.get(s, 'y') ?? 0);
    const w = Number(doc.get(s, 'w') ?? 0);
    const h = Number(doc.get(s, 'h') ?? 0);
    ctx.strokeStyle = inkOf(color, theme);
    ctx.lineWidth = Number(doc.get(s, 'width') ?? 3);
    if (type === 'rect') {
      ctx.strokeRect(x, y, w, h);
    } else if (type === 'ellipse') {
      ctx.beginPath();
      ctx.ellipse(x + w / 2, y + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (type === 'line') {
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + w, y + h);
      ctx.stroke();
    } else if (type === 'pen') {
      const pts = (doc.get(s, 'pts') as number[] | undefined) ?? [];
      ctx.beginPath();
      for (let k = 0; k < pts.length; k += 2) (k ? ctx.lineTo : ctx.moveTo).call(ctx, x + pts[k], y + pts[k + 1]);
      if (pts.length === 2) ctx.lineTo(x + pts[0] + 0.1, y + pts[1]);
      ctx.stroke();
    } else if (type === 'note') {
      ctx.fillStyle = color;
      ctx.shadowColor = 'rgba(0,0,0,0.18)';
      ctx.shadowBlur = 10;
      ctx.shadowOffsetY = 3;
      ctx.fillRect(x, y, w, h);
      ctx.shadowColor = 'transparent';
      if (opts.editing !== s.id) {
        ctx.fillStyle = '#1c1a14';
        ctx.font = '15px "Atkinson Hyperlegible", system-ui, sans-serif';
        ctx.textBaseline = 'top';
        const lines = wrapLines(ctx, doc.text(s).str, w - 20);
        lines.slice(0, Math.floor((h - 16) / 20)).forEach((ln, i) => ctx.fillText(ln, x + 10, y + 10 + i * 20));
      }
    }
    if (opts.selected === s.id) {
      const b = bounds(doc, s);
      const pad = 6;
      ctx.strokeStyle = theme.select;
      ctx.lineWidth = 1.5 / cam.scale;
      ctx.setLineDash([6 / cam.scale, 4 / cam.scale]);
      if (type === 'pen') {
        const pts = (doc.get(s, 'pts') as number[] | undefined) ?? [];
        const xs = pts.filter((_, i) => i % 2 === 0);
        const ys = pts.filter((_, i) => i % 2 === 1);
        ctx.strokeRect(x + Math.min(...xs) - pad, y + Math.min(...ys) - pad, Math.max(...xs) - Math.min(...xs) + pad * 2, Math.max(...ys) - Math.min(...ys) + pad * 2);
      } else ctx.strokeRect(b.x - pad, b.y - pad, b.w + pad * 2, b.h + pad * 2);
      ctx.setLineDash([]);
    }
  }

  const d = opts.draft;
  if (d) {
    ctx.strokeStyle = inkOf(d.color, theme);
    ctx.lineWidth = 3;
    ctx.beginPath();
    if (d.type === 'pen') for (let k = 0; k < d.pts.length; k += 2) (k ? ctx.lineTo : ctx.moveTo).call(ctx, d.pts[k], d.pts[k + 1]);
    else if (d.type === 'rect') ctx.rect(d.x0, d.y0, d.x1 - d.x0, d.y1 - d.y0);
    else if (d.type === 'ellipse') ctx.ellipse((d.x0 + d.x1) / 2, (d.y0 + d.y1) / 2, Math.abs(d.x1 - d.x0) / 2, Math.abs(d.y1 - d.y0) / 2, 0, 0, Math.PI * 2);
    else {
      ctx.moveTo(d.x0, d.y0);
      ctx.lineTo(d.x1, d.y1);
    }
    ctx.stroke();
  }

  // other people's cursors, drawn at constant screen size
  for (const p of opts.peers) {
    if (p.client === opts.myClient || p.x === undefined || p.y === undefined) continue;
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.scale(1 / cam.scale, 1 / cam.scale);
    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, 17);
    ctx.lineTo(4.5, 13);
    ctx.lineTo(8, 20);
    ctx.lineTo(10.5, 19);
    ctx.lineTo(7, 12);
    ctx.lineTo(12.5, 12);
    ctx.closePath();
    ctx.fill();
    ctx.font = '600 12px system-ui, sans-serif';
    const tw = ctx.measureText(p.name).width;
    ctx.fillRect(12, 20, tw + 12, 20);
    ctx.fillStyle = '#fff';
    ctx.textBaseline = 'middle';
    ctx.fillText(p.name, 18, 30.5);
    ctx.restore();
  }
}
