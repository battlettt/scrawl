import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ShapeState } from '../shared/crdt.ts';
import { LIMITS } from '../shared/protocol.ts';
import { Connection } from './connection.ts';
import { hitTest, paint, toWorld, type Camera, type Draft, type Theme } from './draw.ts';
import { clientIdFor, me } from './identity.ts';

type Tool = 'select' | 'pen' | 'rect' | 'ellipse' | 'line' | 'note' | 'hand';

const TOOLS: { id: Tool; key: string; label: string; icon: string }[] = [
  { id: 'select', key: 'v', label: 'Select and move', icon: 'M5 3l14 8-6 1.5L10 19z' },
  { id: 'hand', key: 'h', label: 'Pan', icon: 'M8 12V5.5a1.5 1.5 0 013 0V11m0-6.5a1.5 1.5 0 013 0V11m0-4.5a1.5 1.5 0 013 0V14a6 6 0 01-6 6h-1a6 6 0 01-5-2.7L3.5 14a1.5 1.5 0 012.5-1.6L8 15' },
  { id: 'pen', key: 'p', label: 'Pen', icon: 'M4 20c3-1 4-3 6-6l7-7a2 2 0 00-3-3l-7 7c-3 2-5 3-6 6z' },
  { id: 'rect', key: 'r', label: 'Rectangle', icon: 'M4 6h16v12H4z' },
  { id: 'ellipse', key: 'o', label: 'Ellipse', icon: 'M12 5c4.4 0 8 3.1 8 7s-3.6 7-8 7-8-3.1-8-7 3.6-7 8-7z' },
  { id: 'line', key: 'l', label: 'Line', icon: 'M5 19L19 5' },
  { id: 'note', key: 'n', label: 'Sticky note', icon: 'M5 4h14v10l-6 6H5zM13 20v-6h6' },
];

const INKS = ['#1f2328', '#e5484d', '#3e63dd', '#30a46c', '#f76b15'];
const COLOR_NAMES: Record<string, string> = { '#1f2328': 'ink', '#e5484d': 'red', '#3e63dd': 'blue', '#30a46c': 'green', '#f76b15': 'orange' };
/** sticky notes use a pastel paired with the current ink */
const NOTE_FOR: Record<string, string> = {
  '#1f2328': '#fde68a',
  '#e5484d': '#fecaca',
  '#3e63dd': '#bfdbfe',
  '#30a46c': '#bbf7d0',
  '#f76b15': '#fed7aa',
};

function readTheme(el: HTMLElement): Theme {
  const cs = getComputedStyle(el);
  const v = (n: string) => cs.getPropertyValue(n).trim();
  return { bg: v('--board'), dot: v('--dot'), ink: v('--ink'), select: v('--accent') };
}

export function Board({ board }: { board: string }) {
  const [conn, setConn] = useState<Connection | null>(null);
  useEffect(() => {
    let c: Connection | null = null;
    let cancelled = false;
    clientIdFor(board).then((client) => {
      if (cancelled) return;
      c = new Connection(board, Connection.restore(board, client), me());
      c.start();
      (window as unknown as { __scrawl: Connection }).__scrawl = c; // read by the Playwright test
      setConn(c);
    });
    return () => {
      cancelled = true;
      c?.stop();
    };
  }, [board]);
  if (!conn) return <div className="loading">Opening board…</div>;
  return <Canvas conn={conn} />;
}

function Canvas({ conn }: { conn: Connection }) {
  const doc = conn.replica.doc;
  const state = useSyncExternalStore(
    (fn) => conn.subscribe(fn),
    () => conn.state,
  );
  const [tool, setTool] = useState<Tool>('pen');
  const [ink, setInk] = useState(INKS[0]);
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [, bump] = useState(0);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const cam = useRef<Camera>({ x: 0, y: 0, scale: 1 });
  const view = useRef({ w: 0, h: 0 });
  const draft = useRef<Draft | null>(null);
  const drag = useRef<{ kind: 'pan' | 'move'; sx: number; sy: number; ox: number; oy: number; id?: string; last: number } | null>(null);
  const theme = useRef<Theme | null>(null);
  const frame = useRef(0);
  const spaceDown = useRef(false);
  const live = useRef({ selected, editing, peers: state.peers });
  live.current = { selected, editing, peers: state.peers };

  const redraw = useMemo(
    () => () => {
      if (frame.current) return;
      frame.current = requestAnimationFrame(() => {
        frame.current = 0;
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx || !theme.current) return;
        paint(ctx, doc, cam.current, view.current, theme.current, {
          ...live.current,
          draft: draft.current,
          myClient: conn.replica.client,
        });
      });
    },
    [doc, conn],
  );

  // size the canvas to its box at device resolution; re-read colours on theme change
  useEffect(() => {
    const canvas = canvasRef.current!;
    const wrap = wrapRef.current!;
    theme.current = readTheme(wrap);
    const ro = new ResizeObserver(() => {
      const r = wrap.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      view.current = { w: r.width, h: r.height };
      canvas.width = Math.round(r.width * dpr);
      canvas.height = Math.round(r.height * dpr);
      redraw();
    });
    ro.observe(wrap);
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const onScheme = () => {
      theme.current = readTheme(wrap);
      redraw();
    };
    mq.addEventListener('change', onScheme);
    return () => {
      ro.disconnect();
      mq.removeEventListener('change', onScheme);
    };
  }, [redraw]);

  useEffect(() => doc.onChange(() => (redraw(), bump((n) => n + 1))), [doc, redraw]);
  useEffect(redraw, [selected, editing, state.peers, redraw]);

  // a shape someone else deleted can't stay selected
  const shape = (id: string | null): ShapeState | undefined => {
    const s = id ? doc.shapes.get(id) : undefined;
    return s && doc.isVisible(s) ? s : undefined;
  };
  if (selected && !shape(selected)) queueMicrotask(() => setSelected(null));
  if (editing && !shape(editing)) queueMicrotask(() => setEditing(null));

  const maxZ = () => doc.visibleShapes().reduce((m, s) => Math.max(m, Number(doc.get(s, 'z') ?? 0)), 0);

  const screenPoint = (e: { clientX: number; clientY: number }) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { sx: e.clientX - r.left, sy: e.clientY - r.top };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    // keep focus where we put it (the note editor) instead of letting the canvas click blur it
    e.preventDefault();
    if (editing) setEditing(null);
    const { sx, sy } = screenPoint(e);
    const w = toWorld(cam.current, sx, sy);
    (e.target as Element).setPointerCapture(e.pointerId);
    if (tool === 'hand' || spaceDown.current || e.button === 1) {
      drag.current = { kind: 'pan', sx, sy, ox: cam.current.x, oy: cam.current.y, last: 0 };
      return;
    }
    if (tool === 'select') {
      const hit = hitTest(doc, w.x, w.y, 8 / cam.current.scale);
      setSelected(hit?.id ?? null);
      if (hit) drag.current = { kind: 'move', sx: w.x, sy: w.y, ox: Number(doc.get(hit, 'x') ?? 0), oy: Number(doc.get(hit, 'y') ?? 0), id: hit.id, last: 0 };
      return;
    }
    if (tool === 'note') {
      // clicking an existing note with the note tool edits it instead of stacking a new one on top
      const hit = hitTest(doc, w.x, w.y, 0);
      if (hit && doc.get(hit, 'type') === 'note') {
        setSelected(hit.id);
        setEditing(hit.id);
        return;
      }
      const sh = conn.replica.nextShapeId();
      conn.edit({ k: 'set', sh, f: { type: 'note', x: Math.round(w.x - 90), y: Math.round(w.y - 20), w: 180, h: 150, color: NOTE_FOR[ink], z: maxZ() + 1 } });
      setSelected(sh);
      setEditing(sh);
      return;
    }
    draft.current = { type: tool, color: ink, x0: w.x, y0: w.y, x1: w.x, y1: w.y, pts: [w.x, w.y] };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const { sx, sy } = screenPoint(e);
    const w = toWorld(cam.current, sx, sy);
    conn.cursor(w.x, w.y);
    const d = drag.current;
    if (d?.kind === 'pan') {
      cam.current.x = d.ox - (sx - d.sx) / cam.current.scale;
      cam.current.y = d.oy - (sy - d.sy) / cam.current.scale;
      redraw();
    } else if (d?.kind === 'move' && d.id) {
      // send moves ~12 times a second so others see the drag, not just the drop
      const now = performance.now();
      if (now - d.last > 80) {
        d.last = now;
        conn.edit({ k: 'set', sh: d.id, f: { x: Math.round(d.ox + w.x - d.sx), y: Math.round(d.oy + w.y - d.sy) } });
      }
    } else if (draft.current) {
      const dr = draft.current;
      dr.x1 = w.x;
      dr.y1 = w.y;
      if (dr.type === 'pen') {
        const lx = dr.pts[dr.pts.length - 2];
        const ly = dr.pts[dr.pts.length - 1];
        if (Math.hypot(w.x - lx, w.y - ly) > 1.5 / cam.current.scale && dr.pts.length < LIMITS.maxStrokePoints * 2) dr.pts.push(w.x, w.y);
      }
      redraw();
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (d?.kind === 'move' && d.id) {
      const { sx, sy } = screenPoint(e);
      const w = toWorld(cam.current, sx, sy);
      if (w.x !== d.sx || w.y !== d.sy) conn.edit({ k: 'set', sh: d.id, f: { x: Math.round(d.ox + w.x - d.sx), y: Math.round(d.oy + w.y - d.sy) } });
    }
    const dr = draft.current;
    draft.current = null;
    if (!dr) return;
    const sh = conn.replica.nextShapeId();
    const z = maxZ() + 1;
    if (dr.type === 'pen') {
      // a click without movement is not a stroke (and a double-click to edit a note must not leave dots)
      if (dr.pts.length < 4) return redraw();
      const xs = dr.pts.filter((_, i) => i % 2 === 0);
      const ys = dr.pts.filter((_, i) => i % 2 === 1);
      const x = Math.floor(Math.min(...xs));
      const y = Math.floor(Math.min(...ys));
      const pts = dr.pts.map((v, i) => Math.round((v - (i % 2 ? y : x)) * 10) / 10);
      conn.edit({ k: 'set', sh, f: { type: 'pen', x, y, w: Math.ceil(Math.max(...xs)) - x, h: Math.ceil(Math.max(...ys)) - y, pts, color: dr.color, width: 3, z } });
    } else {
      if (Math.hypot(dr.x1 - dr.x0, dr.y1 - dr.y0) < 4) return redraw();
      const box =
        dr.type === 'line'
          ? { x: dr.x0, y: dr.y0, w: dr.x1 - dr.x0, h: dr.y1 - dr.y0 }
          : { x: Math.min(dr.x0, dr.x1), y: Math.min(dr.y0, dr.y1), w: Math.abs(dr.x1 - dr.x0), h: Math.abs(dr.y1 - dr.y0) };
      const r = (v: number) => Math.round(v);
      conn.edit({ k: 'set', sh, f: { type: dr.type, x: r(box.x), y: r(box.y), w: r(box.w), h: r(box.h), color: dr.color, width: 3, z } });
    }
    redraw();
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    const { sx, sy } = screenPoint(e);
    const w = toWorld(cam.current, sx, sy);
    const hit = hitTest(doc, w.x, w.y, 4);
    if (hit && doc.get(hit, 'type') === 'note') {
      setSelected(hit.id);
      setEditing(hit.id);
    }
  };

  // wheel pans; ctrl/cmd + wheel (and trackpad pinch) zooms around the pointer
  useEffect(() => {
    const canvas = canvasRef.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const c = cam.current;
      if (e.ctrlKey || e.metaKey) {
        const { sx, sy } = screenPoint(e);
        const before = toWorld(c, sx, sy);
        c.scale = Math.min(4, Math.max(0.2, c.scale * Math.exp(-e.deltaY * 0.01)));
        c.x = before.x - sx / c.scale;
        c.y = before.y - sy / c.scale;
      } else {
        c.x += e.deltaX / c.scale;
        c.y += e.deltaY / c.scale;
      }
      redraw();
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [redraw]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement) return;
      if (e.key === ' ') {
        spaceDown.current = e.type === 'keydown';
        return;
      }
      if (e.type !== 'keydown' || e.metaKey || e.ctrlKey) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && live.current.selected) {
        conn.edit({ k: 'del', sh: live.current.selected });
        setSelected(null);
        return;
      }
      if (e.key === 'Escape') setSelected(null);
      const t = TOOLS.find((x) => x.key === e.key.toLowerCase());
      if (t) setTool(t.id);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
    };
  }, [conn]);

  // ---- sticky note editing: the textarea is a view, every keystroke becomes RGA ops ----
  const editShape = shape(editing);
  const noteText = editShape ? doc.text(editShape) : null;
  useEffect(() => {
    const ta = textRef.current;
    if (!ta || !noteText || ta.value === noteText.str) return;
    // someone else typed in this note: keep our caret next to the same character
    const caretId = ta.selectionStart > 0 ? ta.dataset.ids?.split(',')[ta.selectionStart - 1] : null;
    ta.value = noteText.str;
    const at = caretId ? noteText.ids.indexOf(caretId) + 1 : 0;
    ta.setSelectionRange(at, at);
  });
  useEffect(() => {
    if (editing) textRef.current?.focus();
  }, [editing]);

  const onNoteInput = () => {
    const ta = textRef.current!;
    if (!editShape || !noteText) return;
    let next = ta.value;
    if (next.length > LIMITS.maxNoteChars) next = ta.value = next.slice(0, LIMITS.maxNoteChars);
    const old = noteText.str;
    let p = 0;
    while (p < old.length && p < next.length && old[p] === next[p]) p++;
    let s = 0;
    while (s < old.length - p && s < next.length - p && old[old.length - 1 - s] === next[next.length - 1 - s]) s++;
    const removed = noteText.ids.slice(p, old.length - s);
    const inserted = next.slice(p, next.length - s);
    if (removed.length) conn.edit({ k: 'rm', sh: editShape.id, ids: removed });
    if (inserted) conn.edit({ k: 'ins', sh: editShape.id, after: p ? noteText.ids[p - 1] : null, t: inserted.slice(0, LIMITS.maxInsertChars) });
  };

  const share = async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      prompt('Copy this link', location.href);
    }
  };

  const c = cam.current;
  const nx = editShape ? Number(doc.get(editShape, 'x')) : 0;
  const ny = editShape ? Number(doc.get(editShape, 'y')) : 0;
  const others = state.peers.filter((p) => p.client !== conn.replica.client);
  const statusText =
    state.status === 'live'
      ? state.pending
        ? `Syncing ${state.pending} edit${state.pending === 1 ? '' : 's'}`
        : 'Live'
      : state.status === 'connecting'
        ? 'Connecting…'
        : state.pending
          ? `Offline · ${state.pending} edit${state.pending === 1 ? '' : 's'} saved here`
          : 'Offline';

  return (
    <div className="board" ref={wrapRef} data-status={state.status}>
      <canvas
        ref={canvasRef}
        className={`tool-${tool}`}
        aria-label="Whiteboard canvas"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={onDoubleClick}
      />
      {editShape && noteText && (
        <textarea
          ref={textRef}
          className="note-editor"
          aria-label="Note text"
          defaultValue={noteText.str}
          data-ids={noteText.ids.join(',')}
          onInput={onNoteInput}
          onBlur={() => setEditing(null)}
          onKeyDown={(e) => e.key === 'Escape' && setEditing(null)}
          style={{
            left: (nx - c.x) * c.scale,
            top: (ny - c.y) * c.scale,
            width: Number(doc.get(editShape, 'w')) * c.scale,
            height: Number(doc.get(editShape, 'h')) * c.scale,
            fontSize: 15 * c.scale,
            background: String(doc.get(editShape, 'color')),
          }}
        />
      )}

      <header className="topbar">
        <a className="wordmark" href="/" aria-label="scrawl home">
          scrawl
        </a>
        <nav className="toolbar" aria-label="Tools">
          {TOOLS.map((t) => (
            <button key={t.id} className="tool" aria-pressed={tool === t.id} title={`${t.label} (${t.key.toUpperCase()})`} aria-label={t.label} onClick={() => setTool(t.id)}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d={t.icon} />
              </svg>
            </button>
          ))}
          <span className="sep" aria-hidden="true" />
          {INKS.map((col) => (
            <button key={col} className="swatch" aria-pressed={ink === col} aria-label={`Colour ${COLOR_NAMES[col]}`} style={{ '--sw': col === INKS[0] ? 'var(--ink)' : col } as React.CSSProperties} onClick={() => {
              setInk(col);
              const sel = shape(selected);
              if (sel) conn.edit({ k: 'set', sh: sel.id, f: { color: doc.get(sel, 'type') === 'note' ? NOTE_FOR[col] : col } });
            }} />
          ))}
          {selected && (
            <>
              <span className="sep" aria-hidden="true" />
              <button className="tool" aria-label="Delete selected" title="Delete (Del)" onClick={() => (conn.edit({ k: 'del', sh: selected }), setSelected(null))}>
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" />
                </svg>
              </button>
            </>
          )}
        </nav>
        <div className="people">
          <ul className="avatars" aria-label="People on this board">
            {others.slice(0, 5).map((p) => (
              <li key={p.client} title={p.name} style={{ background: p.color }}>
                {p.name.split(' ').map((w) => w[0]).join('')}
              </li>
            ))}
          </ul>
          <button className="share" onClick={share}>
            {copied ? 'Link copied' : 'Share'}
          </button>
        </div>
      </header>

      <footer className="statusbar">
        <span className={`pill ${state.status}`} role="status" data-testid="status">
          <i aria-hidden="true" />
          {statusText}
          {state.status === 'live' && others.length > 0 && <> · {others.length + 1} here</>}
        </span>
        <label className="wifi">
          <input type="checkbox" checked={state.forcedOffline} onChange={(e) => conn.setForcedOffline(e.target.checked)} data-testid="offline-toggle" />
          Simulate Wi-Fi drop
        </label>
        {state.error && <span className="error">{state.error}</span>}
      </footer>
    </div>
  );
}
