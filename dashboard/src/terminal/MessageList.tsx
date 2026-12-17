// The chat's message list, virtualized: only the rows in view (plus OVERSCAN px above and below) are mounted; the rest
// is stood in for by two spacers sized from measured (or, not yet seen, estimated) row heights. It keeps the newest
// message in view while the user is at the bottom, and otherwise keeps the row they are reading still when rows above
// it change height or older ones are loaded in front.
import { forwardRef, memo, ReactNode, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Engine, Item } from './client';
import { Markdown } from './markdown';
import { NoticeCard, PermissionCard, ResultLine, ToolCard } from './items';
import { MessageImages } from './Attachments';
import { Speaker } from './Speaker';
import { JumpToBottom } from './JumpToBottom';

const OVERSCAN = 900;

/** What every row needs besides its item; keep it memoized so rows only re-render when their own item changes. */
export interface RowCtx {
  idPrefix: string; root: string; agentName: string; engine: Engine; autoLabel: string | null;
  onDecide: (it: Extract<Item, { kind: 'permission' }>, d: 'allow' | 'allowAlways' | 'deny', extra?: { message?: string; answers?: Record<string, string> }) => Promise<void>;
  onNotice: (it: Item, action: string, args?: Record<string, unknown>) => Promise<unknown>;
}

export const MessageRow = memo(function MessageRow({ it, speaker, first, ctx }: { it: Item; speaker: boolean; first: boolean; ctx: RowCtx }) {
  const auto = ctx.autoLabel !== null;
  return (
    <div id={`${ctx.idPrefix}${it.id}`} className={`row r-${it.kind}${first ? ' first' : ''}`}>
      {speaker && <Speaker user={it.kind === 'user'} auto={auto} at={it.at} name={it.kind === 'user' ? (auto ? `${ctx.autoLabel} export (automatic)` : 'You') : ctx.agentName} engine={ctx.engine} />}
      {it.kind === 'user' && <div className="bubble user">{it.attachments?.length ? <MessageImages images={it.attachments} /> : null}<div className="pre">{it.text}</div></div>}
      {it.kind === 'assistant' && <div className="bubble claude"><Markdown text={it.text} />{it.streaming && <span className="caret" />}</div>}
      {it.kind === 'tool' && <ToolCard item={it} root={ctx.root} />}
      {it.kind === 'permission' && <PermissionCard item={it} root={ctx.root} onDecide={(d, extra) => ctx.onDecide(it, d, extra)} />}
      {it.kind === 'notice' && <NoticeCard n={it} onAction={(a, args) => ctx.onNotice(it, a, args)} />}
      {it.kind === 'result' && <ResultLine item={it} />}
    </div>
  );
});

// ---- height estimates for rows not measured yet (only the scrollbar size depends on them) ----
const estimates = new WeakMap<Item, number>();
const lineCount = (s: string) => { let n = 1; for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) n++; return n; };
function estimate(it: Item): number {
  let h = estimates.get(it);
  if (h !== undefined) return h;
  switch (it.kind) {
    case 'user': h = 60 + Math.ceil(it.text.length / 90) * 21; break;
    case 'assistant': h = 40 + lineCount(it.text) * 20 + Math.ceil(it.text.length / 110) * 8; break;
    case 'tool': h = ['Edit', 'MultiEdit', 'Write', 'ApplyPatch'].includes(it.name) && it.status === 'done'
      ? 90 + Math.min(400, lineCount(String(it.input?.old_string ?? '')) + lineCount(String(it.input?.new_string ?? it.input?.content ?? ''))) * 17 : 46; break;
    case 'permission': h = 220; break;
    case 'notice': h = 110; break;
    default: h = 36;
  }
  estimates.set(it, h);
  return h;
}

export interface ChatListHandle { jump(): void; scrollToItem(id: string): void }

interface VRowProps { it: Item; speaker: boolean; first: boolean; ctx: RowCtx; reg: (id: string, el: HTMLDivElement) => () => void }
const VRow = memo(function VRow({ it, speaker, first, ctx, reg }: VRowProps) {
  const el = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => reg(it.id, el.current!), [it.id, reg]);
  return <div ref={el} className="vrow"><MessageRow it={it} speaker={speaker} first={first} ctx={ctx} /></div>;
});

/** First index whose end is past y (offsets has n + 1 entries). */
function findRow(offsets: Float64Array, n: number, y: number) {
  let lo = 0, hi = n;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (offsets[mid + 1] <= y) lo = mid + 1; else hi = mid; }
  return lo;
}

export const ChatList = forwardRef<ChatListHandle, {
  items: Item[]; ctx: RowCtx; className?: string; threshold?: number;
  header?: ReactNode; footer?: ReactNode; onNearTop?: () => void;
}>(function ChatList({ items, ctx, className = '', threshold = 140, header, footer, onNearTop }, ref) {
  const sc = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const heights = useRef(new Map<string, number>());
  const nodes = useRef(new Map<string, HTMLDivElement>());
  const stick = useRef(true);
  // the row at the top of the view and where it sits in the scroll content (px); kept there when rows above change height
  const anchor = useRef<{ id: string; pos: number } | null>(null);
  const target = useRef<string | null>(null);
  // Height changes above the view are absorbed by the top spacer (drift) while the user scrolls, not by writing
  // scrollTop: that would cancel a smooth (wheel) scroll after its first frame. Folded back into scrollTop once
  // scrolling stops, near the top, or when older messages are loaded in front (settle).
  const drift = useRef(0);
  const settle = useRef(false);
  const firstId = useRef<string | undefined>(undefined);
  const lastTop = useRef(0);
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [vp, setVp] = useState({ top: 0, h: 0 });
  const [, setTick] = useState(0);
  const [away, setAway] = useState(false);
  const rerender = useCallback(() => setTick((t) => t + 1), []);

  // row heights change after the first render (images, expanding a tool card): measure, then lay out again
  const ro = useMemo(() => (typeof ResizeObserver === 'undefined' ? null : new ResizeObserver((entries) => {
    let changed = false;
    for (const e of entries) {
      const id = (e.target as HTMLElement).dataset.vid!;
      const h = (e.target as HTMLElement).getBoundingClientRect().height;
      if (id && heights.current.get(id) !== h && nodes.current.get(id) === e.target) { heights.current.set(id, h); changed = true; }
    }
    if (changed) rerender();
  })), [rerender]);
  useEffect(() => () => ro?.disconnect(), [ro]);

  const reg = useCallback((id: string, el: HTMLDivElement) => {
    el.dataset.vid = id;
    nodes.current.set(id, el);
    ro?.observe(el);
    return () => { ro?.unobserve(el); if (nodes.current.get(id) === el) nodes.current.delete(id); };
  }, [ro]);

  // ---- layout: offsets of every row inside the list ----
  const n = items.length;
  const offsets = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) offsets[i + 1] = offsets[i] + (heights.current.get(items[i].id) ?? estimate(items[i]));
  const total = offsets[n];
  const latest = useRef({ items, offsets });
  latest.current = { items, offsets };
  const indexOf = (id: string) => { for (let i = n - 1; i >= 0; i--) if (items[i].id === id) return i; return -1; };

  const base = () => { const s = sc.current, l = list.current; return s && l ? l.getBoundingClientRect().top - s.getBoundingClientRect().top + s.scrollTop : 0; };
  const viewH = vp.h || 1000;
  let start: number, end: number;
  const t = target.current ? indexOf(target.current) : -1;
  if (t >= 0) { start = findRow(offsets, n, offsets[t] - viewH); end = findRow(offsets, n, offsets[t] + viewH) + 1; }
  else if (stick.current) { start = findRow(offsets, n, total - viewH - OVERSCAN); end = n; }
  else { const top = vp.top - base() - drift.current; start = findRow(offsets, n, top - OVERSCAN); end = findRow(offsets, n, top + viewH + OVERSCAN) + 1; }
  start = Math.max(0, Math.min(start, n)); end = Math.max(start, Math.min(end, n));

  /** Top of a row inside the scroll content (independent of the scroll position). */
  const posOf = (el: HTMLElement, node: HTMLElement) => node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
  const setTop = (el: HTMLElement, v: number) => { el.scrollTop = v; lastTop.current = el.scrollTop; };

  // ---- after every render: measure new rows, then put the scroll position where it belongs (before paint) ----
  useLayoutEffect(() => {
    const el = sc.current;
    if (!el) return;
    if (items[0]?.id !== firstId.current) { if (firstId.current !== undefined) settle.current = true; firstId.current = items[0]?.id; }
    let changed = false;
    for (const [id, node] of nodes.current) {
      const h = node.getBoundingClientRect().height;
      if (heights.current.get(id) !== h) { heights.current.set(id, h); changed = true; }
    }
    if (changed) { rerender(); return; } // lays out again with the real heights before the browser paints
    if (target.current) {
      const node = nodes.current.get(target.current);
      target.current = null;
      if (node) { stick.current = false; node.scrollIntoView({ block: 'center' }); }
      return;
    }
    if (stick.current) {
      if (drift.current) { drift.current = 0; rerender(); }
      if (Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) > 1) setTop(el, el.scrollHeight);
      return;
    }
    const a = anchor.current;
    const i = a ? indexOf(a.id) : -1;
    if (!a || i < 0) return;
    const node = nodes.current.get(a.id);
    const now = node ? posOf(el, node) : base() + offsets[i] + drift.current;
    const shift = now - a.pos;
    const d = drift.current;
    const settling = settle.current;
    settle.current = false;
    // a spacer change is only safe well below the top: there the spacer cannot run out (or leave a gap)
    const room = OVERSCAN + viewH, top = el.scrollTop - base();
    if (!settling && top > room && top - (d - shift) > room) {
      if (Math.abs(shift) >= 0.5) { drift.current = d - shift; rerender(); }
      return;
    }
    if (Math.abs(shift) >= 0.5) { setTop(el, el.scrollTop + shift); a.pos = now; }
    if (d) { drift.current = 0; settle.current = true; rerender(); } // the next pass moves scrollTop by the spacer change
  });

  // the scroller itself resizes with the window and the composer
  useEffect(() => {
    const el = sc.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const r = new ResizeObserver(() => setVp({ top: el.scrollTop, h: el.clientHeight }));
    r.observe(el);
    return () => r.disconnect();
  }, []);

  const nearTop = useRef(onNearTop);
  nearTop.current = onNearTop;
  useEffect(() => () => clearTimeout(idle.current), []);
  const onScroll = () => {
    const el = sc.current;
    if (!el) return;
    // Any move up lets go of the bottom at once (a wheel scroll moves only a few px in its first frame; snapping back
    // would cancel it); only moving down near the end, or reaching it, follows the newest message again. Content
    // shrinking at the bottom (the browser clamps scrollTop) is not a move up.
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (el.scrollTop < lastTop.current - 0.5 && dist > 1) stick.current = false;
    else if (dist <= 1 || (dist < threshold && el.scrollTop > lastTop.current + 0.5)) stick.current = true;
    lastTop.current = el.scrollTop;
    setAway(!stick.current);
    const { items: its, offsets: off } = latest.current;
    const b = base();
    if (its.length) {
      const k = Math.min(findRow(off, its.length, el.scrollTop - b - drift.current), its.length - 1);
      const node = nodes.current.get(its[k].id);
      anchor.current = { id: its[k].id, pos: node ? posOf(el, node) : b + off[k] + drift.current };
    }
    setVp({ top: el.scrollTop, h: el.clientHeight });
    clearTimeout(idle.current);
    idle.current = setTimeout(() => { if (drift.current && !stick.current) { settle.current = true; rerender(); } }, 200);
    // start loading older pages a few screens before the top, so scrolling up does not stop to wait for them
    if (el.scrollTop < Math.max(1500, 4 * el.clientHeight)) nearTop.current?.();
  };

  // Far away: straight to the end (a smooth scroll through thousands of rows would keep mounting them on the way).
  const jump = () => {
    const el = sc.current;
    if (!el) return;
    const far = el.scrollHeight - el.scrollTop - el.clientHeight > 2 * el.clientHeight;
    stick.current = true;
    anchor.current = null;
    drift.current = 0;
    if (far) { setTop(el, el.scrollHeight); rerender(); } else el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };
  useImperativeHandle(ref, () => ({
    jump,
    scrollToItem(id: string) {
      const node = nodes.current.get(id);
      if (node) { stick.current = false; node.scrollIntoView({ block: 'center', behavior: 'smooth' }); return; }
      target.current = id;
      drift.current = 0;
      rerender();
    },
  }), [rerender]);

  const rows: ReactNode[] = [];
  for (let i = start; i < end; i++) {
    const it = items[i];
    const speaker = i === 0 || (it.kind === 'user') !== (items[i - 1].kind === 'user');
    rows.push(<VRow key={it.id} it={it} speaker={speaker} first={i === 0} ctx={ctx} reg={reg} />);
  }
  return (
    <>
      <div className={`msgs ${className}`} ref={sc} onScroll={onScroll}>
        {header}
        {n > 0 && (
          <div className="vlist" ref={list}>
            <div style={{ height: Math.max(0, offsets[start] + drift.current) }} />
            {rows}
            <div style={{ height: total - offsets[end] }} />
          </div>
        )}
        {footer}
      </div>
      <JumpToBottom show={away} onClick={jump} />
    </>
  );
});

/** Top of the list when the chat has older messages than the ones shown. Collapsed: one line and a button; nothing of
 *  the hidden part is loaded or rendered. Expanded: older pages load as the user scrolls up. */
export function OlderBar({ count, expanded, loading, error, canCollapse, onShow, onRetry, onCollapse }: {
  count: number; expanded: boolean; loading: boolean; error: string | null; canCollapse: boolean;
  onShow: () => void; onRetry: () => void; onCollapse: () => void;
}) {
  if (!count && !canCollapse) return null;
  return (
    <div className={`older-bar${loading ? ' loading' : ''}`}>
      {loading ? <><span className="spinner" /> <span>Loading older messages…</span></>
        : error ? <><span className="fail-text">Could not load older messages: {error}</span> <button className="btn small-btn" onClick={onRetry}>Retry</button></>
        : count && !expanded ? <><span>Older conversation — {count.toLocaleString()} message{count === 1 ? '' : 's'}</span> <button className="btn small-btn" onClick={onShow}>Show older messages</button></>
        : count ? <><span>{count.toLocaleString()} older message{count === 1 ? '' : 's'} — scroll up to load</span> <button className="btn small-btn" onClick={onRetry}>Load more</button></>
        : <span>Start of the conversation</span>}
      {canCollapse && !loading && <button className="linkish" onClick={onCollapse}>Collapse older messages</button>}
    </div>
  );
}
