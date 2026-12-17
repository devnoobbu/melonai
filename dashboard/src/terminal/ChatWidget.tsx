import { projectKey } from '../project';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ai, AiConfig, ConnState, Engine, EventStream, ImageRef, Item, PermissionMode, ServiceEvent, SessionInfo } from './client';
import { BackgroundTasks } from './BackgroundTasks';
import { AutoReadOnly, statusLabel } from './AiTerminal';
import { AgentMark, Icon } from './icons';
import { StatusText } from './melon';
import { ChatList, OlderBar, RowCtx } from './MessageList';
import { Composer, ComposerHandle } from './Composer';
import { hasItem, PAGE, updateItem, useConversation } from './useConversation';
import './terminal.css';

// Floating shortcut to the AI Terminal on every other tab: the same conversation (shared active chat and draft), in a
// mini panel. Collapsed by default; when the user opens the AI Terminal tab it flies into the full chat and goes away.

// Per project: each project remembers its own open chat and widget state.
// Looked up on every read and write: the key follows the project in the side menu.
const read = <T,>(k: string, d: T): T => { try { const r = localStorage.getItem(projectKey(k)); return r === null ? d : JSON.parse(r); } catch { return d; } };
const write = (k: string, v: unknown) => { try { localStorage.setItem(projectKey(k), JSON.stringify(v)); } catch { /* storage unavailable */ } };
const ABSORB_MS = 480;
const GENIE_MS = 560, SIDE_PTS = 16;
// The icon falls asleep (public/sleeping-melon.gif) when the AI has not been used for this long: no chat open, nothing
// running, and the user has not opened the widget or the AI Terminal tab (counted from page load).
const SLEEP_MS = 60_000;

// The icon can be dragged anywhere; its spot is kept as the distance from the nearest left/right and top/bottom edge,
// so it stays in its corner when the window is resized. The panel opens beside it, always inside the window.
type Pos = { h: 'l' | 'r'; x: number; v: 't' | 'b'; y: number };
const FAB = 56, EDGE = 12, GAP = 12, DRAG_PX = 4;
const DEFAULT_POS: Pos = { h: 'r', x: 24, v: 'b', y: 24 };
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
function fabAt(p: Pos, w: number, h: number) {
  return {
    left: clamp(p.h === 'l' ? p.x : w - FAB - p.x, EDGE, Math.max(EDGE, w - FAB - EDGE)),
    top: clamp(p.v === 't' ? p.y : h - FAB - p.y, EDGE, Math.max(EDGE, h - FAB - EDGE)),
  };
}
function toPos(left: number, top: number, w: number, h: number): Pos {
  const right = left + FAB / 2 > w / 2, bottom = top + FAB / 2 > h / 2;
  return { h: right ? 'r' : 'l', x: Math.round(right ? w - FAB - left : left), v: bottom ? 'b' : 't', y: Math.round(bottom ? h - FAB - top : top) };
}
function panelAt(fab: { left: number; top: number }, w: number, h: number) {
  const width = Math.min(400, w - 2 * EDGE);
  const height = Math.max(240, Math.min(580, h - FAB - GAP - 2 * EDGE));
  const fits = (n: number) => n >= height + GAP + EDGE;
  const right = fab.left + FAB / 2 > w / 2, spaceAbove = fab.top, spaceBelow = h - fab.top - FAB;
  const maxTop = Math.max(EDGE, h - height - EDGE), maxLeft = Math.max(EDGE, w - width - EDGE);
  // above or below the icon when it fits there, otherwise beside it (icon half-way up a short window)
  const side = !fits(spaceAbove) && !fits(spaceBelow) && (right ? fab.left : w - fab.left - FAB) >= width + GAP + EDGE;
  const lower = fab.top + FAB / 2 > h / 2;
  const above = side || fits(spaceAbove) === fits(spaceBelow) ? (fits(spaceAbove) ? lower : spaceAbove > spaceBelow) : fits(spaceAbove);
  const top = clamp(side ? fab.top + FAB / 2 - height / 2 : above ? fab.top - GAP - height : fab.top + FAB + GAP, EDGE, maxTop);
  const left = clamp(side ? (right ? fab.left - GAP - width : fab.left + FAB + GAP) : right ? fab.left + FAB - width : fab.left, EDGE, maxLeft);
  return { left, top, width, height, above, originX: clamp(fab.left + FAB / 2 - left, 0, width) };
}

export default function ChatWidget({ hidden, onExpand, onOpenSettings }: { hidden: boolean; onExpand: () => void; onOpenSettings: () => void }) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<'shown' | 'absorbing' | 'gone'>(hidden ? 'gone' : 'shown');
  const [conn, setConn] = useState<ConnState>('connecting');
  const [sessions, setSessions] = useState<Record<string, SessionInfo>>({});
  const [config, setConfig] = useState<AiConfig | null>(null);
  const [activeId, setActiveIdState] = useState<string | null>(() => read('ai.active', null));
  const [err, setErr] = useState<string | null>(null);
  const [hasDraft, setHasDraft] = useState(false);
  const activeRef = useRef(activeId);
  activeRef.current = activeId;
  const openRef = useRef(open);
  openRef.current = open;
  const panelRef = useRef<HTMLDivElement>(null);
  const fabRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<ComposerHandle>(null);

  const [pos, setPos] = useState<Pos>(() => read('ai.widgetPos', DEFAULT_POS));
  const [drag, setDrag] = useState<{ left: number; top: number } | null>(null);
  const [vp, setVp] = useState({ w: innerWidth, h: innerHeight });
  const dragRef = useRef<{ id: number; sx: number; sy: number; left: number; top: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  useEffect(() => {
    const r = () => setVp({ w: innerWidth, h: innerHeight });
    addEventListener('resize', r);
    return () => removeEventListener('resize', r);
  }, []);

  const setActiveId = useCallback((id: string | null) => { setActiveIdState(id); write('ai.active', id); }, []);
  const { conv, setConv, pushDelta, load: loadConv, older, loadOlder, expand, collapse } = useConversation({ onMissing: () => setActiveId(null), onError: setErr });

  const loadState = useCallback(async () => {
    const s = await ai.state();
    setSessions(s.sessions); setConfig(s.config);
    if (openRef.current) await loadConv(activeRef.current);
    return { seq: s.seq, bootId: s.bootId };
  }, [loadConv]);

  const onEvent = useCallback((ev: ServiceEvent) => {
    const isActive = ev.convId && ev.convId === activeRef.current;
    switch (ev.type) {
      case 'conv.updated':
        if (ev.conv.id === activeRef.current) setConv((c) => (c ? { ...c, ...ev.conv } : c));
        break;
      case 'conv.deleted':
        setSessions((s) => { const n = { ...s }; delete n[ev.convId]; return n; });
        if (isActive) { setActiveId(null); setConv(null); }
        break;
      case 'conv.status':
        setSessions((s) => ({ ...s, [ev.convId]: { ...(s[ev.convId] ?? { rateLimit: null }), status: ev.status, pid: ev.pid } }));
        if (isActive) setConv((c) => (c ? { ...c, session: { ...c.session ?? { rateLimit: null }, status: ev.status, pid: ev.pid } } : c));
        break;
      case 'conv.tasks':
        if (isActive) setConv((c) => (c ? { ...c, session: { ...c.session ?? { status: 'idle', pid: null, rateLimit: null }, tasks: ev.tasks } } : c));
        break;
      case 'item.add':
        if (isActive) setConv((c) => (c && !hasItem(c.items, ev.item.id) ? { ...c, items: [...c.items, ev.item] } : c));
        break;
      case 'item.update':
        if (isActive) setConv((c) => (c ? { ...c, items: updateItem(c.items, ev.itemId, (i) => ({ ...i, ...ev.patch } as Item)) } : c));
        break;
      case 'item.delta':
        if (isActive) pushDelta(ev.itemId, ev.text);
        break;
    }
  }, [setActiveId, setConv, pushDelta]);

  // Open: the live event stream (like the AI Terminal tab). Collapsed: a light status poll for the running ring, so the
  // page is not holding a stream open on every tab.
  const live = open && phase === 'shown';
  useEffect(() => {
    if (!live) return;
    const s = new EventStream(onEvent, (st) => setConn(st), loadState);
    s.start();
    return () => s.stop();
  }, [live, onEvent, loadState]);
  useEffect(() => {
    if (live || phase !== 'shown') return;
    const poll = () => ai.state().then((s) => { setSessions(s.sessions); setConfig(s.config); setConn('online'); }, () => setConn('offline'));
    poll();
    const t = setInterval(poll, 3000);
    return () => clearInterval(t);
  }, [live, phase]);

  useEffect(() => { if (open && conn === 'online') loadConv(activeId); }, [open, activeId, conn]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (open) requestAnimationFrame(() => inputRef.current?.focus()); }, [open]);

  // Leaving / entering the AI Terminal tab.
  useEffect(() => {
    if (!hidden) {
      if (phase === 'shown') return;
      setActiveIdState(read('ai.active', null)); // the full terminal may have changed it (the composer re-reads the draft when it mounts)
      setPhase('shown');
      return;
    }
    if (phase !== 'shown') return;
    const el = openRef.current ? panelRef.current : fabRef.current;
    const done = () => { setPhase('gone'); setOpen(false); setConv(null); };
    if (!el || matchMedia('(prefers-reduced-motion: reduce)').matches) { done(); return; }
    setPhase('absorbing');
    requestAnimationFrame(() => {
      const from = el.getBoundingClientRect();
      const to = absorbTarget(!openRef.current);
      const panel = openRef.current;
      const kf: Keyframe[] = panel
        // panel: its contents fade first, then the empty card grows into the chat column and dissolves into it
        ? [{ transform: 'none', opacity: 1 }, { opacity: 1, offset: 0.55 },
           { transform: `translate(${to.left - from.left}px, ${to.top - from.top}px) scale(${to.width / from.width}, ${to.height / from.height})`, opacity: 0 }]
        // icon: flies into the chat's message box and shrinks away
        : [{ transform: 'none', opacity: 1 }, { opacity: 0.9, offset: 0.6 },
           { transform: `translate(${to.left + to.width / 2 - (from.left + from.width / 2)}px, ${to.top + to.height / 2 - (from.top + from.height / 2)}px) scale(.3)`, opacity: 0 }];
      el.style.transformOrigin = panel ? '0 0' : '50% 50%';
      if (panel) for (const c of Array.from(el.children)) c.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, fill: 'forwards' });
      el.animate(kf, { duration: ABSORB_MS, easing: 'cubic-bezier(.45, 0, .2, 1)', fill: 'forwards' }).finished.then(done, done);
    });
  }, [hidden]); // eslint-disable-line react-hooks/exhaustive-deps

  // Minimize: the panel is sucked into the icon like the macOS "genie" effect. The CSS closed state applies at once
  // (transitions off while .minimizing); the animation overrides it until it ends.
  const genieRef = useRef<Animation | null>(null);
  const [minimizing, setMinimizing] = useState(false);
  const stopGenie = () => { genieRef.current?.cancel(); genieRef.current = null; setMinimizing(false); };
  const minimize = () => {
    const el = panelRef.current, fabEl = fabRef.current;
    setOpen(false);
    if (!el || !fabEl || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const p = el.getBoundingClientRect(), f = fabEl.getBoundingClientRect();
    genieRef.current?.cancel();
    setMinimizing(true);
    const a = el.animate(genieFrames(p.width, p.height, f.left + f.width / 2 - p.left, f.top + f.height / 2 - p.top),
      { duration: GENIE_MS, fill: 'forwards' });
    genieRef.current = a;
    fabEl.animate([{ transform: 'scale(1)' }, { transform: 'scale(1)', offset: 0.7 }, { transform: 'scale(1.18)', offset: 0.88 }, { transform: 'scale(1)' }],
      { duration: GENIE_MS + 120, easing: 'ease-out' });
    const end = () => { if (genieRef.current === a) stopGenie(); };
    a.finished.then(end, () => {});
  };
  const toggle = () => { if (open) minimize(); else { stopGenie(); setOpen(true); } };

  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') minimize(); };
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [open]);


  // ---- sleep when the AI is left alone: any use (open widget, AI Terminal tab, a running chat) restarts the countdown ----
  const [asleep, setAsleep] = useState(false);
  const working = Object.values(sessions).some((s) => s.status !== 'idle');
  useEffect(() => {
    setAsleep(false);
    if (open || working || phase !== 'shown') return;
    const t = setTimeout(() => setAsleep(true), SLEEP_MS);
    return () => clearTimeout(t);
  }, [open, working, phase]);

  // stable row context (rows re-render only when their own item changes)
  const convId = conv?.id ?? '';
  const rowEngine: Engine = conv?.engine ?? 'claude';
  const autoLabel = conv?.auto?.label ?? null;
  const openSettings = useRef(onOpenSettings);
  openSettings.current = onOpenSettings;
  const rowCtx = useMemo<RowCtx>(() => ({
    idPrefix: 'witem-', root: '', agentName: rowEngine === 'codex' ? 'Codex' : 'Claude', engine: rowEngine, autoLabel,
    onDecide: (it, d, extra) => ai.decide(convId, it.requestId, d, extra).then(() => {}),
    onNotice: (it, a, args) => (a === 'open-settings' ? Promise.resolve(openSettings.current()) : a === 'stop' ? ai.stop(convId) : ai.noticeAction(convId, it.id, a, args)),
  }), [convId, rowEngine, autoLabel]);
  const sendRef = useRef<(t: string, images: ImageRef[]) => Promise<boolean>>(async () => false);
  const onSend = useCallback((t: string, images: ImageRef[]) => sendRef.current(t, images), []);

  if (phase === 'gone') return null;

  const act = async (fn: () => Promise<unknown>) => { setErr(null); try { await fn(); } catch (e) { setErr((e as Error).message); } };
  // A new chat uses the engine and model last picked in the AI Terminal tab (shared via localStorage).
  const engine: Engine = conv ? (conv.engine ?? 'claude') : (read<Engine | null>('ai.newEngine', null) ?? config?.defaultEngine ?? 'claude');
  const agent = engine === 'codex' ? 'Codex' : 'Claude';
  const model = conv ? conv.model : engine === 'codex' ? (read<string | null>('ai.newModel.codex', null) ?? config?.codexDefaultModel ?? '') : (read<string | null>('ai.newModel', null) ?? config?.defaultModel ?? '');
  const perm: PermissionMode = conv?.permissionMode ?? (read<PermissionMode | ''>('ai.newPerm', '') || config?.defaultPermissionMode || 'default');
  const status = conv?.session?.status ?? 'idle';
  const busy = status !== 'idle';
  const background = status === 'background';
  const anyBusy = working;
  const sleeping = asleep && !open && !anyBusy;
  const needsYou = Object.values(sessions).some((s) => s.status === 'waiting');

  sendRef.current = async (t, images) => {
    setErr(null);
    try {
      let id = conv?.id;
      if (!id) { const c = await ai.create({ engine, model, permissionMode: perm }); id = c.id; setActiveId(c.id); setConv(c); }
      await ai.send(id, t, images);
      return true;
    } catch (e) { setErr((e as Error).message); return false; }
  };
  const canSend = hasDraft && conn === 'online';
  const newChat = () => { setActiveId(null); setConv(null); inputRef.current?.focus(); };

  const fabTitle = (needsYou ? 'AI chat — Claude is waiting for your approval' : anyBusy ? 'AI chat — Claude is melon-ating on it 🍉' : sleeping ? 'AI chat — sleeping, click to wake it' : 'AI chat') + ' (drag to move)';
  const fab = drag ?? fabAt(pos, vp.w, vp.h);
  const pnl = panelAt(fab, vp.w, vp.h);

  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    dragRef.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, left: fab.left, top: fab.top, moved: false };
    // capture at once, so a quick flick that leaves the icon before the drag threshold still drags it
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* pointer already released */ }
  };
  const onPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.sx, dy = e.clientY - d.sy;
    if (!d.moved) {
      if (Math.hypot(dx, dy) < DRAG_PX) return;
      d.moved = true;
    }
    setDrag({ left: clamp(d.left + dx, EDGE, vp.w - FAB - EDGE), top: clamp(d.top + dy, EDGE, vp.h - FAB - EDGE) });
  };
  const endDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    dragRef.current = null;
    if (!d.moved) return;
    suppressClick.current = true;
    const p = toPos(drag?.left ?? d.left, drag?.top ?? d.top, vp.w, vp.h);
    setPos(p); write('ai.widgetPos', p); setDrag(null);
  };

  return (
    <div className={`aiw${phase === 'absorbing' ? ' absorbing' : ''}${open ? ' open' : ''}${minimizing ? ' minimizing' : ''}${drag ? ' dragging' : ''}${pnl.above ? '' : ' below'}`}>
      <div ref={panelRef} className="aiw-panel" role="dialog" aria-label="AI chat" aria-hidden={!open} inert={!open}
        style={{ left: pnl.left, top: pnl.top, width: pnl.width, height: pnl.height, transformOrigin: `${pnl.originX}px ${pnl.above ? '100%' : '0'}` }}>
        <div className="aiw-head">
          <span className="avatar aiw-ava"><AgentMark engine={engine} size={15} /></span>
          <div className="aiw-title">
            <b title={conv?.title}>{conv?.title ?? 'New chat'}</b>
            <span className={`aiw-status s-${status}`}>{busy && <span className="spinner" />}{conn === 'online' ? <StatusText status={status} engine={engine} label={statusLabel(status, engine)} /> : `Service ${conn}`}</span>
          </div>
          <button className="icon ghost" title="New chat" onClick={newChat}><Icon name="plus" size={15} /></button>
          <button className="icon ghost" title="Open in the AI Terminal" onClick={onExpand}><Icon name="panel" size={15} /></button>
          <button className="icon ghost" title="Minimize (Esc)" onClick={minimize}><Icon name="chevDown" size={16} /></button>
        </div>
        {err && <div className="error-bar" onClick={() => setErr(null)}>{err}</div>}
        {conn === 'offline' ? (
          <div className="aiw-empty">
            <p className="muted">The AI Terminal service is not running.</p>
            <button className="btn" onClick={onExpand}>Open the AI Terminal</button>
          </div>
        ) : (
          <ChatList key={conv?.id ?? 'new'} items={conv?.items ?? []} ctx={rowCtx} className="aiw-msgs" threshold={100} onNearTop={older.expanded && !older.error ? loadOlder : undefined}
            header={<>
              {(!conv || (!conv.items.length && !conv.olderCount)) && (
                <div className="aiw-empty">
                  <span className="avatar big"><AgentMark engine={engine} size={26} /></span>
                  <p className="muted small">Ask for a change from any tab — tests or dashboard. This is the same chat as the AI Terminal.</p>
                </div>
              )}
              {conv && <OlderBar count={conv.olderCount ?? 0} {...older} canCollapse={older.expanded && conv.items.length > PAGE} onShow={expand} onRetry={loadOlder} onCollapse={collapse} />}
            </>}
            footer={background && conv
              ? <BackgroundTasks tasks={conv.session?.tasks ?? []} canSend={canSend} onStop={(id) => act(() => ai.stopTask(conv.id, id))} onStopAll={() => act(() => ai.stop(conv.id))} onSendAnyway={() => inputRef.current?.send()} />
              : busy && <div className="thinking"><span className="spinner" /> <StatusText status={status} engine={engine} label={statusLabel(status, engine)} /></div>} />
        )}
        {conv?.auto ? <AutoReadOnly label={conv.auto.label} busy={busy} onStop={() => act(() => ai.stop(conv.id))} onNewChat={newChat} /> : (
          <Composer ref={inputRef} className="aiw-composer" small online={conn === 'online'} busy={busy} onSend={onSend} onContent={setHasDraft}
            placeholder={busy ? `${agent} is working — you can type your next message` : `Ask ${agent} for a change…`}
            hint={<><kbd>Enter</kbd> to send</>} stopDisabled={status === 'stopping'} onStop={() => conv && act(() => ai.stop(conv.id))} />
        )}
      </div>
      <button ref={fabRef} className={`aiw-fab${anyBusy ? ' busy' : ''}${needsYou ? ' attn' : ''}${sleeping ? ' asleep' : ''}`} title={fabTitle} aria-label={fabTitle} aria-expanded={open}
        style={{ left: fab.left, top: fab.top }}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}        onClick={() => { if (suppressClick.current) { suppressClick.current = false; return; } toggle(); }}>
        {open ? <Icon name="chevDown" size={24} /> : <img className="aiw-fab-ico" src={anyBusy ? '/thinking-melon.gif' : sleeping ? '/sleeping-melon.gif' : '/melon-chat.gif'} alt="" aria-hidden="true" draggable={false} />}
      </button>
    </div>
  );
}

/** macOS-style "genie" minimize for a W x H panel into the point (fx, fy) (panel coordinates). The edge facing the icon
 *  first pinches into a curved funnel; then the content slides down through the funnel into the icon. A clip-path keeps
 *  the funnel fixed on screen while a translate moves the content. Worked out as if the icon is below the panel and
 *  mirrored when it is above. */
function genieFrames(W: number, H: number, fx: number, fy: number): Keyframe[] {
  const down = fy > H / 2;
  const N = Math.max(down ? fy : H - fy, H); // funnel end (icon centre), measured from the far edge
  const A = 20, E = 40; // half the funnel neck; margin so the shadow is not clipped at the start
  const L = fx - A, R = fx + A;
  // s: horizontal squeeze of the content towards the icon; the clip is drawn in screen terms and divided back by s
  const frame = (t: number, l: number, r: number, bl: number, br: number, m: number, n: number, d: number, s: number, opacity: number, offset: number, easing: string): Keyframe => {
    const pt = (px: number, py: number) => `${Math.round((fx + (px - fx) / s) * 10) / 10}px ${Math.round((down ? py - d : H - py + d) * 10) / 10}px`;
    // each side is an S-curve (cubic from the top corner to the neck, both handles at height m), sampled as a polygon
    const side = (x0: number, x1: number) => Array.from({ length: SIDE_PTS + 1 }, (_, i) => {
      const u = i / SIDE_PTS, w = 3 * u * u - 2 * u * u * u; // x eases between the two ends
      return [x0 + (x1 - x0) * w, (1 - u) ** 3 * t + 3 * u * (1 - u) * m + u ** 3 * n] as const;
    });
    const right = side(r, br), left = side(l, bl).reverse();
    const poly = [...right, ...left].map(([px, py]) => pt(px, py)).join(', ');
    return { offset, easing, opacity, visibility: 'visible', clipPath: `polygon(${poly})`, transformOrigin: `${fx}px 0`,
      transform: `translateY(${down ? d : -d}px) scaleX(${s})` };
  };
  return [
    frame(-E, -E, W + E, -E, W + E, H / 2, H + E, 0, 1, 1, 0, 'cubic-bezier(.4, 0, .6, 1)'),
    frame(-E, -E, W + E, L, R, H * 0.55, H, 0, 1, 1, 0.38, 'cubic-bezier(.5, 0, .8, .6)'),
    frame(N, L, R, L, R, N, N, N, 0.2, 0.5, 1, 'linear'),
  ];
}

/** Where the widget lands in the AI Terminal: its chat column (or message box for the icon). The terminal usually is
 *  still connecting at this moment, so otherwise predict the column from the tab bar and the remembered side panes. */
function absorbTarget(icon: boolean) {
  const el = document.querySelector(icon ? '.ai-term .composer-box' : '.ai-term .chat');
  if (el) return el.getBoundingClientRect();
  const nav = document.querySelector('nav.tabs')?.getBoundingClientRect();
  const left = (nav?.left ?? 24) + (read('ai.showHistory', true) ? 274 : 0);
  const right = (nav?.right ?? innerWidth - 24) - (read('ai.showCtx', true) ? 324 : 0);
  const top = Math.max(0, (nav?.bottom ?? 100) + 14);
  const r = { left, top, width: right - left, height: Math.max(300, innerHeight - top - 16) };
  return icon ? { left: r.left + 16, top: r.top + r.height - 110, width: r.width - 32, height: 96 } : r;
}
