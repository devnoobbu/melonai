import { currentProject } from '../project';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePersisted } from '../usePersisted';
import { useFillViewport } from '../useFillViewport';
import {
  ai, AiConfig, CliStatus, CodexUsage, ConnState, Conversation, ConversationMeta, Engine, ENGINE_NAME, EventStream, ImageRef, Item, ModelInfo, Notification, Op, PermissionMode, Project, Runtime,
  ServiceEvent, SessionInfo, SetupStatus, startServiceFromQa, SERVICE_URL, Usage,
} from './client';
import { CopyButton } from './markdown';
import { NoticeCard } from './items';
import { ProjectPanel } from './ProjectPanel';
import { BackgroundTasks } from './BackgroundTasks';
import { AgentMark, ClaudeMark, CodexMark, Icon } from './icons';
import { Dropdown } from './Dropdown';
import { Collapse } from '../Collapse';
import { StatusText } from './melon';
import { ChatList, ChatListHandle, OlderBar, RowCtx } from './MessageList';
import { Composer, ComposerHandle } from './Composer';
import { hasItem, PAGE, updateItem, useConversation } from './useConversation';
import './terminal.css';

export const PERMS: { value: PermissionMode; label: string; hint: string }[] = [
  { value: 'default', label: 'Ask before edits & commands', hint: 'Every file edit and every command that is not read-only asks for approval.' },
  { value: 'acceptEdits', label: 'Auto-accept edits (commands ask)', hint: "File edits apply without asking. Shell commands still ask (Claude Code never auto-runs commands in this mode); the project's own checks (type check, build, UI check) are pre-approved." },
  { value: 'auto', label: 'Auto (asks only for risky actions)', hint: "Claude Code's auto mode: its safety classifier approves routine edits and commands and asks you only for risky ones (deleting, pushing, installing, touching secrets…)." },
  { value: 'plan', label: 'Plan only (no changes)', hint: 'Claude reads and plans; it cannot edit files or run commands until you approve the plan.' },
];
// The same modes in Codex terms (approval policy + sandbox; see ai-terminal/codex-session.ts codexPolicy).
const CODEX_HINTS: Record<PermissionMode, string> = {
  default: 'Codex asks before every file change and every command it does not know to be read-only (approval policy "untrusted", workspace sandbox).',
  acceptEdits: 'Edits and commands inside the project sandbox run without asking; Codex asks before anything outside it (approval policy "on-request"). Codex has no "edits only" mode.',
  auto: 'Same as auto-accept for Codex: it works inside the project sandbox and asks only to go beyond it (approval policy "on-request").',
  plan: 'Read-only sandbox: Codex reads and plans; any change needs your approval first.',
};
export const permHint = (mode: PermissionMode, engine: Engine = 'claude') => (engine === 'codex' ? CODEX_HINTS[mode] : PERMS.find((p) => p.value === mode)?.hint ?? '');
// One assistant for both the test automation and the dashboard: it works out where a change belongs and asks when unsure.
const SUGGEST = [
  'Why did the last automation run fail? Read the run log and explain.',
  'Which test cases are Blocked and what would unblock them?',
  'Add a small "last updated" timestamp under the dashboard title.',
]
export const STATUS_LABEL: Record<string, string> = { idle: 'Ready', starting: 'Starting Claude Code…', running: 'Claude is working…', waiting: 'Waiting for your approval', stopping: 'Stopping…', background: 'Working in background…' };
export const statusLabel = (status: string, engine?: Engine) => engine === 'codex'
  ? ({ starting: 'Starting Codex…', running: 'Codex is working…' } as Record<string, string>)[status] ?? STATUS_LABEL[status]
  : STATUS_LABEL[status];

function dateGroup(iso: string) {
  const d = new Date(iso), now = new Date();
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = (day(now) - day(d)) / 86400000;
  return diff < 1 ? 'Today' : diff < 2 ? 'Yesterday' : diff < 7 ? 'Previous 7 days' : diff < 30 ? 'Previous 30 days' : 'Older';
}

export default function AiTerminal({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [conn, setConn] = useState<ConnState>('connecting');
  const [connInfo, setConnInfo] = useState('');
  const [convs, setConvs] = useState<ConversationMeta[]>([]);
  const [sessions, setSessions] = useState<Record<string, SessionInfo>>({});
  const [ops, setOps] = useState<Op[]>([]);
  const [notifs, setNotifs] = useState<Notification[]>([]);
  const [config, setConfig] = useState<AiConfig | null>(null);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [codexUsage, setCodexUsage] = useState<CodexUsage | null>(null);
  const [activeId, setActiveId] = usePersisted<string | null>('ai.active', null);
  const [modelsBy, setModelsBy] = useState<Record<Engine, ModelInfo[]>>({ claude: [], codex: [] });
  const [modelsErrBy, setModelsErrBy] = useState<Record<Engine, string | null>>({ claude: null, codex: null });
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  const [codexCli, setCodexCli] = useState<CliStatus | null>(null);
  const [runtime, setRuntime] = useState<Runtime | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // The draft lives in the Composer (typing must not re-render the chat); here only whether there is something to send.
  const [hasDraft, setHasDraft] = useState(false);
  const [newModel, setNewModel] = usePersisted<string | null>('ai.newModel', null);
  const [newCodexModel, setNewCodexModel] = usePersisted<string | null>('ai.newModel.codex', null);
  const [newEngine, setNewEngine] = usePersisted<Engine | null>('ai.newEngine', null);
  const [newPerm, setNewPerm] = usePersisted<PermissionMode | ''>('ai.newPerm', '');
  const [search, setSearch] = useState('');
  const [showRaw, setShowRaw] = useState(false);
  const [showHistory, setShowHistory] = usePersisted('ai.showHistory', true);
  const [showCtx, setShowCtx] = usePersisted('ai.showCtx', true);
  const activeRef = useRef(activeId);
  activeRef.current = activeId;
  const streamRef = useRef<EventStream | null>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const listRef = useRef<ChatListHandle>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // "Ask Claude about this document": start the message with a reference to it and put the cursor after it.
  const askAbout = useCallback((text: string) => composerRef.current?.append(text), []);
  const [termEl, setTermEl] = useState<HTMLDivElement | null>(null);
  useFillViewport(termEl);

  const { conv, setConv, pushDelta, load: loadConv, older, loadOlder, expand, collapse } = useConversation({ onMissing: () => setActiveId(null), onError: setErr });

  const loadState = useCallback(async () => {
    const s = await ai.state();
    setConvs(s.conversations); setSessions(s.sessions); setOps(s.ops); setNotifs(s.notifications); setConfig(s.config); setUsage(s.usage ?? null); setCodexUsage(s.codexUsage ?? null);
    await loadConv(activeRef.current);
    return { seq: s.seq, bootId: s.bootId };
  }, [loadConv]);

  const refreshSide = useCallback(() => {
    ai.setup().then(setSetup).catch(() => {});
    ai.codexSetup().then((r) => setCodexCli(r.cli)).catch(() => {});
    ai.runtime().then(setRuntime).catch(() => {});
    ai.project().then(setProject).catch(() => {});
  }, []);

  const loadModels = useCallback((force = false, engine: Engine = 'claude') => {
    setModelsErrBy((m) => ({ ...m, [engine]: null }));
    ai.models(force, engine).then((r) => setModelsBy((m) => ({ ...m, [engine]: r.models }))).catch((e) => setModelsErrBy((m) => ({ ...m, [engine]: e.message })));
  }, []);

  const onEvent = useCallback((ev: ServiceEvent) => {
    const isActive = ev.convId && ev.convId === activeRef.current;
    switch (ev.type) {
      case 'conv.updated':
        if ((ev.conv.project ?? '') !== currentProject()) break; // a chat of another project
        setConvs((l) => [ev.conv, ...l.filter((c) => c.id !== ev.conv.id)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
        if (ev.conv.id === activeRef.current) setConv((c) => (c ? { ...c, ...ev.conv } : c));
        break;
      case 'conv.deleted':
        setConvs((l) => l.filter((c) => c.id !== ev.convId));
        if (isActive) { setActiveId(null); setConv(null); }
        break;
      case 'conv.status':
        setSessions((s) => ({ ...s, [ev.convId]: { ...(s[ev.convId] ?? { rateLimit: null }), status: ev.status, pid: ev.pid } }));
        if (isActive) setConv((c) => (c ? { ...c, session: { ...c.session ?? { rateLimit: null }, status: ev.status, pid: ev.pid } } : c));
        break;
      case 'conv.tasks':
        setSessions((s) => ({ ...s, [ev.convId]: { ...(s[ev.convId] ?? { status: 'idle', pid: null, rateLimit: null }), tasks: ev.tasks } }));
        if (isActive) setConv((c) => (c ? { ...c, session: { ...c.session ?? { status: 'idle', pid: null, rateLimit: null }, tasks: ev.tasks } } : c));
        break;
      case 'conv.ratelimit':
        setSessions((s) => ({ ...s, [ev.convId]: { ...(s[ev.convId] ?? { status: 'idle', pid: null }), rateLimit: ev.info } }));
        if (isActive) setConv((c) => (c ? { ...c, session: { ...c.session ?? { rateLimit: null }, rateLimit: ev.info } } : c));
        break;
      case 'usage':
        setUsage(ev.usage);
        break;
      case 'usage.codex':
        setCodexUsage(ev.usage);
        break;
      case 'item.add':
        if (isActive) setConv((c) => (c && !hasItem(c.items, ev.item.id) ? { ...c, items: [...c.items, ev.item] } : c));
        break;
      case 'item.update':
        if (isActive) setConv((c) => (c ? { ...c, items: updateItem(c.items, ev.itemId, (i) => ({ ...i, ...ev.patch } as Item)) } : c));
        break;
      case 'item.delta':
        if (isActive) pushDelta(ev.itemId, ev.text); // applied once per frame
        break;
      case 'conv.files':
        if (isActive) setConv((c) => (c ? { ...c, changedFiles: ev.changedFiles } : c));
        break;
      case 'op.update':
        setOps((l) => [...l.filter((o) => o.id !== ev.op.id), ev.op]);
        break;
      case 'op.output':
        setOps((l) => l.map((o) => (o.id === ev.opId ? { ...o, output: (o.output + ev.text).slice(-30000) } : o)));
        break;
      case 'notification':
        setNotifs((l) => [...l.filter((n) => n.id !== ev.notification.id), ev.notification]);
        break;
    }
  }, [setActiveId, setConv, pushDelta]);

  useEffect(() => {
    const s = new EventStream(onEvent, (st, info) => { setConn(st); setConnInfo(info ?? ''); if (st === 'online') { refreshSide(); loadModels(); loadModels(false, 'codex'); } }, loadState);
    streamRef.current = s;
    s.start();
    return () => s.stop();
  }, [onEvent, loadState, refreshSide, loadModels]);

  useEffect(() => { if (conn === 'online') loadConv(activeId); }, [activeId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Success / info banners (e.g. "Restart Completed") dismiss themselves on the service, so they don't come back on refresh.
  const autoDismissed = useRef(new Set<string>());
  useEffect(() => {
    if (conn !== 'online') return;
    for (const n of notifs) {
      if (n.resolved || (n.level !== 'success' && n.level !== 'info') || autoDismissed.current.has(n.id)) continue;
      autoDismissed.current.add(n.id);
      setTimeout(() => {
        ai.notificationAction(n.id, 'dismiss').catch(() => {});
        setNotifs((l) => l.map((x) => (x.id === n.id ? { ...x, resolved: 'Dismissed' } : x)));
      }, 8000);
    }
  }, [notifs, conn]);

  useEffect(() => {
    if (conn !== 'online') return;
    const t = setInterval(() => { ai.runtime().then(setRuntime).catch(() => {}); }, 10000);
    const t2 = setInterval(() => { ai.project().then(setProject).catch(() => {}); }, 30000);
    return () => { clearInterval(t); clearInterval(t2); };
  }, [conn]);

  // ---- actions ----
  const act = async (fn: () => Promise<unknown>) => { setErr(null); try { await fn(); } catch (e) { setErr((e as Error).message); } };

  const engine: Engine = conv ? (conv.engine ?? 'claude') : (newEngine ?? config?.defaultEngine ?? 'claude');
  const models = modelsBy[engine];
  const modelsErr = modelsErrBy[engine];
  const model = conv ? conv.model : engine === 'codex' ? (newCodexModel ?? config?.codexDefaultModel ?? '') : (newModel ?? config?.defaultModel ?? '');
  const perm: PermissionMode = conv?.permissionMode ?? (newPerm || config?.defaultPermissionMode || 'default');
  const status = conv?.session?.status ?? 'idle';
  const busy = status !== 'idle';
  // The reply is done but background work goes on: sending needs a deliberate "Send anyway", never a plain Enter.
  const background = status === 'background';
  const bgTasks = conv?.session?.tasks ?? [];

  // A new chat is only a draft (no chat on the service) until its first message: there is never more than one,
  // and leaving it untouched leaves nothing behind. Sending creates it (sendRef below).
  const newChat = () => { setErr(null); setShowRaw(false); setActiveId(null); setConv(null); composerRef.current?.focus(); };
  const newChatRef = useRef(newChat);
  newChatRef.current = newChat;
  // Ctrl+Enter (Cmd+Enter on a Mac) anywhere in the AI Terminal: new chat.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.isComposing) return;
      e.preventDefault();
      newChatRef.current();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  // Leaving an empty chat (e.g. one made by the old "New chat") deletes it. Chats sent from here count as used even
  // before their first message arrives back.
  const sentIds = useRef(new Set<string>());
  const prevActive = useRef(activeId);
  useEffect(() => {
    const prev = prevActive.current;
    prevActive.current = activeId;
    if (!prev || prev === activeId || sentIds.current.has(prev)) return;
    const c = convs.find((x) => x.id === prev);
    if (!c || c.auto || c.itemCount > 0 || c.sessionId || (sessions[prev]?.status ?? 'idle') !== 'idle') return;
    setConvs((l) => l.filter((x) => x.id !== prev));
    ai.remove(prev).catch(() => {});
  }, [activeId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Called by the Composer with its text; true = sent (the Composer then clears itself).
  const sendRef = useRef<(t: string, images: ImageRef[]) => Promise<boolean>>(async () => false);
  sendRef.current = async (t, images) => {
    setErr(null);
    try {
      let id = conv?.id;
      if (!id) {
        const c = await ai.create({ engine, model, permissionMode: perm });
        id = c.id;
        sentIds.current.add(c.id);
        setActiveId(c.id); setConv(c);
      }
      sentIds.current.add(id);
      await ai.send(id, t, images);
      return true;
    } catch (e) { setErr((e as Error).message); return false; }
  };
  const onSend = useCallback((t: string, images: ImageRef[]) => sendRef.current(t, images), []);
  const canSend = hasDraft && conn === 'online';

  const hasMessages = !!conv && (conv.items.length > 0 || (conv.olderCount ?? 0) > 0);
  const setMeta = (patch: { model?: string; permissionMode?: PermissionMode; engine?: Engine }) => {
    // An empty chat can still switch engine; one with messages belongs to its CLI (the picker is disabled then).
    const startsEmpty = !hasMessages;
    if (patch.engine && startsEmpty) setNewEngine(patch.engine);
    if (!conv) {
      if (patch.model !== undefined) ((patch.engine ?? engine) === 'codex' ? setNewCodexModel : setNewModel)(patch.model);
      if (patch.permissionMode) setNewPerm(patch.permissionMode);
      return;
    }
    act(async () => { const m = await ai.patch(conv.id, patch); setConv((c) => (c ? { ...c, ...m } : c)); });
  };

  const attention = useMemo(() => (conv?.items ?? []).filter((i) =>
    (i.kind === 'permission' && i.status === 'pending') || (i.kind === 'notice' && !i.resolved && ['approval', 'manual', 'error'].includes(i.level))), [conv?.items]);
  // the list is virtualized: it mounts the row first if it is out of view
  const jumpTo = (id: string) => listRef.current?.scrollToItem(id);

  const groups = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = convs.filter((c) => !q || `${c.title} ${c.preview}`.toLowerCase().includes(q));
    const g = new Map<string, ConversationMeta[]>();
    for (const c of list) { const k = dateGroup(c.updatedAt); g.set(k, [...(g.get(k) ?? []), c]); }
    return [...g.entries()];
  }, [convs, search]);

  const claudeName = models.find((m) => m.value === model)?.displayName ?? (model || (engine === 'codex' ? 'Codex' : 'Claude'));
  const agent = engine === 'codex' ? 'Codex' : 'Claude';
  const locked = hasMessages;
  const root = project?.root ?? '';

  // Everything a message row needs, stable while it does not change, so rows skip re-rendering on unrelated updates.
  const convId = conv?.id ?? '';
  const autoLabel = conv?.auto?.label ?? null;
  const openSettings = useRef(onOpenSettings);
  openSettings.current = onOpenSettings;
  const rowCtx = useMemo<RowCtx>(() => ({
    idPrefix: 'item-', root, agentName: claudeName, engine, autoLabel,
    onDecide: (it, d, extra) => ai.decide(convId, it.requestId, d, extra).then(() => {}),
    onNotice: (it, a, args) => (a === 'open-settings' ? Promise.resolve(openSettings.current()) : a === 'stop' ? ai.stop(convId) : ai.noticeAction(convId, it.id, a, args)),
  }), [convId, root, claudeName, engine, autoLabel]);
  const rl = conv?.session?.rateLimit;
  const cli = engine === 'codex' ? codexCli : setup?.cli ?? null;
  const cliMissing = cli && (!cli.installed || !cli.launches);
  const notLoggedIn = cli?.auth && !cli.auth.loggedIn;
  const setupName = engine === 'codex' ? 'Codex Setup Manager' : 'Claude Code Setup Manager';

  if (conn === 'offline' || (conn !== 'online' && !convs.length && !config)) {
    return <ServiceOffline conn={conn} info={connInfo} onRetry={() => streamRef.current?.retry()} onOpenSettings={onOpenSettings} />;
  }

  return (
    <div ref={setTermEl} className={`ai-term fill-viewport${showHistory ? '' : ' no-hist'}${showCtx ? '' : ' no-ctx'}`}>
      {/* ---- conversation history ---- */}
      {/* One card that shrinks with the column; the full list and the icon rail stay mounted and crossfade inside it. */}
      <div className="pane pane-hist">
        <aside className="hist-box">
          {/* Minimized: a narrow rail with the same actions as icons (new chat, search, one icon per chat). */}
          <div className={`hist hist-rail${showHistory ? ' off' : ''}`} inert={showHistory}>
            <button className="btn primary rail-btn" title="New chat (Ctrl+Enter)" aria-label="New chat" onClick={newChat}><Icon name="plus" /></button>
            <button className="btn rail-btn rail-search" title="Search chats" aria-label="Search chats" onClick={() => { setShowHistory(true); setTimeout(() => searchRef.current?.focus(), 360); }}><Icon name="search" /></button>
            <div className="rail-list">
              {groups.flatMap(([, list]) => list).map((c) => {
                const st = sessions[c.id]?.status ?? 'idle';
                const working = st !== 'idle';
                return (
                  <button key={c.id} className={`rail-row${c.id === activeId ? ' on' : ''}${st === 'waiting' ? ' attn' : ''}`} title={`${c.title}${c.auto ? ' (automatic run)' : ''}${st === 'waiting' ? '\nWaiting for your approval' : ''}\n${ENGINE_NAME[c.engine ?? 'claude']} · ${histTime(c.updatedAt)}`} onClick={() => setActiveId(c.id)}>
                    {st === 'waiting' ? <span className="attn-mark">?</span> : working ? <span className="spinner" /> : <ChatMark c={c} size={18} />}
                  </button>
                );
              })}
            </div>
          </div>
        <div className={`hist hist-full${showHistory ? '' : ' off'}`} inert={!showHistory}>
          <button className="btn primary new-chat" title="New chat (Ctrl+Enter)" onClick={newChat}><Icon name="plus" /> New chat</button>
          <label className="hist-search"><Icon name="search" /><input ref={searchRef} placeholder="Search chats…" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
          <div className="hist-list">
            {!activeId && (
              <div className="hist-row on" title="Not saved until you send the first message">
                <span className="hist-ico"><AgentMark engine={engine} size={15} /></span>
                <div className="hist-title">New chat</div>
                <div className="hist-meta muted small">draft</div>
              </div>
            )}
            {groups.map(([label, list]) => (
              <div key={label}>
                <div className="hist-group">{label}</div>
                {list.map((c) => <HistoryRow key={c.id} c={c} active={c.id === activeId} working={(sessions[c.id]?.status ?? 'idle') !== 'idle'} waiting={sessions[c.id]?.status === 'waiting'} onOpen={() => setActiveId(c.id)}
                  onRename={(title) => act(async () => { await ai.patch(c.id, { title }); })}
                  onDelete={() => act(async () => { await ai.remove(c.id); })} />)}
              </div>
            ))}
            {!convs.length && <p className="muted small">No conversations yet.</p>}
            {convs.length > 0 && !groups.length && <p className="muted small">No match.</p>}
          </div>
        </div>
        </aside>
      </div>

      {/* ---- conversation ---- */}
      <section className="chat">
        <div className="chat-bar">
          <button className="icon ghost" title={showHistory ? 'Hide history' : 'Show history'} onClick={() => setShowHistory(!showHistory)}><Icon name="menu" /></button>
          {/* AI picker (Claude Code / Codex), then the models of the picked AI. A chat with messages stays on its engine (other AI disabled). */}
          <Dropdown className="pick-ai" label="AI:" value={engine}
            title={`${ENGINE_NAME[engine]}${locked ? `\nThis chat runs on ${ENGINE_NAME[engine]}; start a new chat to use the other one.` : ''}`}
            icon={<span className="pick-ico">{engine === 'codex' ? <CodexMark size={15} /> : <ClaudeMark size={15} />}</span>}
            onChange={(v) => { const en = v as Engine; if (en !== engine) setMeta({ engine: en, model: en === 'codex' ? (newCodexModel ?? config?.codexDefaultModel ?? '') : (newModel ?? config?.defaultModel ?? '') }); }}
            options={(['claude', 'codex'] as Engine[]).map((en) => ({
              value: en,
              label: `${ENGINE_NAME[en]}${locked && en !== engine ? ' (new chat only)' : ''}${en === 'codex' && codexCli && !(codexCli.installed && codexCli.launches) ? ' (not installed)' : ''}`,
              disabled: locked && en !== engine,
              icon: en === 'codex' ? <CodexMark size={16} /> : <ClaudeMark size={16} />,
            }))} />
          <Dropdown className="pick-model" label="Model:" value={model} title={models.find((m) => m.value === model)?.description || claudeName}
            onChange={(v) => setMeta({ model: v })}
            options={[
              { value: '', label: 'Default model' },
              ...models.map((m) => ({ value: m.value, label: m.displayName, hint: m.description })),
              ...(model && !models.some((m) => m.value === model) ? [{ value: model, label: model }] : []),
            ]} />
          <Dropdown label="Mode:" value={perm} title={permHint(perm, engine)}
            icon={<span className="pick-ico mode-ico"><Icon name="gear" size={14} /></span>}
            onChange={(v) => setMeta({ permissionMode: v as PermissionMode })}
            options={PERMS.map((p) => ({ value: p.value, label: p.label, hint: permHint(p.value, engine) }))} />
          <span className="spacer" />
          <button className={`btn bar-btn${showRaw ? ' on' : ''}`} title={`Raw ${ENGINE_NAME[engine]} stream (advanced)`} onClick={() => setShowRaw(!showRaw)} disabled={!conv}><Icon name="code" size={15} /><span className="lbl">Raw stream</span></button>
          <button className={`btn bar-btn${showCtx ? ' on' : ''}`} title={showCtx ? 'Hide project panel' : 'Show project panel'} onClick={() => setShowCtx(!showCtx)}><Icon name="panel" size={15} /><span className="lbl">Project context</span></button>
        </div>
        <div className="chat-sub">
          <div className="chat-title" title={conv?.sessionId ? `${engine === 'codex' ? 'Codex thread' : 'Claude session'} ${conv.sessionId}` : undefined}>{conv?.title ?? 'New chat'}</div>
          <span className={`pill p-${status}`}>{busy && <span className="spinner" />}<StatusText status={status} engine={engine} label={statusLabel(status, engine)} />{conv?.session?.pid ? ` · pid ${conv.session?.pid}` : ''}</span>
          {conn !== 'online' && <span className="pill p-waiting">Service {conn}{connInfo ? `: ${connInfo}` : ''}</span>}
          {conv?.resolvedModel && <span className="muted small">running {conv.resolvedModel}</span>}
          {modelsErr && <span className="small fail-text" title={modelsErr}>Model list unavailable: {modelsErr.slice(0, 80)} <button className="linkish" onClick={() => loadModels(true, engine)}>retry</button></span>}
          {conv?.autoContinue && <button className="pill p-waiting" title="Stopped by the usage limit. Open the notice to continue now or cancel." onClick={() => jumpTo(conv.autoContinue!.noticeId)}>Usage limit · continues {new Date(conv.autoContinue.at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}</button>}
          {!conv?.autoContinue && rl && rl.status && rl.status !== 'allowed' && <span className="pill p-waiting">Usage limit: {rl.status}{rl.resetsAt ? ` · resets ${new Date(rl.resetsAt * 1000).toLocaleTimeString()}` : ''}</span>}
          {rl?.unifiedWindows?.five_hour && <span className="muted small" title="Share of your subscription's 5-hour usage window">5h usage {Math.round(rl.unifiedWindows.five_hour.utilization * 100)}%</span>}
          {engine === 'codex' && typeof rl?.primary?.usedPercent === 'number' && <span className="muted small" title={`Codex usage window${rl.primary.resetsAt ? `, resets ${new Date(rl.primary.resetsAt * 1000).toLocaleString()}` : ''}`}>Codex usage {Math.round(rl.primary.usedPercent)}%{rl.primary.windowDurationMins ? ` of ${Math.round(rl.primary.windowDurationMins / 60)}h window` : ''}</span>}
          {attention.length > 0 && <button className="pill p-attn" onClick={() => jumpTo(attention[0].id)}>⚑ {attention.length} item{attention.length > 1 ? 's' : ''} need{attention.length > 1 ? '' : 's'} you</button>}
        </div>

        {cliMissing && <div className="banner warn">{ENGINE_NAME[engine]} is not available ({cli!.installed ? 'it does not start' : 'not installed'}). <button className="linkish" onClick={onOpenSettings}>Open AI Integration → {setupName}</button></div>}
        {notLoggedIn && <div className="banner warn">{ENGINE_NAME[engine]} authentication required. <button className="linkish" onClick={onOpenSettings}>Log in from AI Integration → {setupName}</button></div>}
        {notifs.filter((n) => !n.resolved).map((n) => <NoticeCard key={n.id} n={n} compact onAction={(a, args) => ai.notificationAction(n.id, a, args)} />)}
        {err && <div className="error-bar" onClick={() => setErr(null)}>{err}</div>}

        {showRaw && conv ? <RawView convId={conv.id} sessionId={conv.sessionId} root={root} engine={engine} /> : (
          <ChatList key={conv?.id ?? 'new'} ref={listRef} items={conv?.items ?? []} ctx={rowCtx} onNearTop={older.expanded && !older.error ? loadOlder : undefined}
            header={<>
              {!hasMessages && (
                <div className="welcome">
                  <span className="avatar big"><AgentMark engine={engine} size={30} /></span>
                  <h2>AI Terminal</h2>
                  <p className="muted">{ENGINE_NAME[engine]} works directly in <span className="mono">{root || 'this repository'}</span>. Just say what you want — it works out whether that is the test automation or the dashboard, and asks you when it is not sure. {permHint(perm, engine)}</p>
                  <div className="suggest">{SUGGEST.map((s) => <button key={s} className="btn" onClick={() => composerRef.current?.setText(s)}>{s}</button>)}</div>
                </div>
              )}
              {conv?.changedFiles && conv.changedFiles.length > 0 && <ChangeSummary files={conv.changedFiles} />}
              {conv && <OlderBar count={conv.olderCount ?? 0} {...older} canCollapse={older.expanded && conv.items.length > PAGE} onShow={expand} onRetry={loadOlder} onCollapse={collapse} />}
            </>}
            footer={background && conv
              ? <BackgroundTasks tasks={bgTasks} canSend={canSend} onStop={(id) => act(() => ai.stopTask(conv.id, id))} onStopAll={() => act(() => ai.stop(conv.id))} onSendAnyway={() => composerRef.current?.send()} />
              : busy && <div className="thinking"><span className="spinner" /> <StatusText status={status} engine={engine} label={statusLabel(status, engine)} /></div>} />
        )}

        {conv?.auto ? <AutoReadOnly label={conv.auto.label} busy={busy} onStop={() => act(() => ai.stop(conv.id))} onNewChat={newChat} /> : (
          <Composer ref={composerRef} online={conn === 'online'} busy={busy} onSend={onSend} onContent={setHasDraft}
            placeholder={background ? 'Background work is still running — wait for "Ready", or type and use "Send my message anyway"' : busy ? `${agent} is working — you can type your next message` : `Ask ${agent} anything — tests or dashboard, it works out where (e.g. "Why did the last run fail?")`}
            hint={<><kbd>Enter</kbd> to send · <kbd>Shift</kbd>+<kbd>Enter</kbd> new line · <kbd>Ctrl</kbd>+<kbd>Enter</kbd> new chat · paste or drop images</>}
            extra={<span className="composer-model muted small" title="Model for this chat (change it above)"><span className="claude-ico"><AgentMark engine={engine} size={13} /></span>{claudeName}</span>}
            stopTitle={background ? 'Stop the background work' : 'Stop'} stopDisabled={status === 'stopping'} onStop={() => conv && act(() => ai.stop(conv.id))} />
        )}
      </section>

      {/* ---- project context ---- */}
      <div className="pane pane-ctx" inert={!showCtx}>
        <ProjectPanel conn={conn} setup={setup} codexCli={codexCli} runtime={runtime} project={project} sessions={sessions} conversations={convs} ops={ops} usage={usage} codexUsage={codexUsage}
          changedFiles={conv?.changedFiles ?? []} onRefresh={refreshSide} onOpenSettings={onOpenSettings} onOpenConv={setActiveId} onReconnect={() => streamRef.current?.retry()} onAsk={askAbout} />
      </div>
    </div>
  );
}

// Today's chats show the time; older ones the date (the group label already says roughly when).
function histTime(iso: string) {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: '2-digit' });
}

/** A chat's icon in the history: the logo of the AI it runs on (the busy melon replaces it while it works). */
function ChatMark({ c, size }: { c: ConversationMeta; size: number }) {
  return c.engine === 'codex' ? <CodexMark size={size} /> : <ClaudeMark size={size} />;
}

function HistoryRow({ c, active, working, waiting, onOpen, onRename, onDelete }: { c: ConversationMeta; active: boolean; working: boolean; waiting: boolean; onOpen: () => void; onRename: (t: string) => void; onDelete: () => void }) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(c.title);
  const [confirm, setConfirm] = useState(false);
  if (confirm) {
    return (
      <div className="hist-row confirm">
        <span className="small">Delete “{c.title}”? Its messages are removed from the AI Terminal.</span>
        <div className="bug-btns"><button className="btn danger small-btn" onClick={onDelete}>Delete</button><button className="btn small-btn" onClick={() => setConfirm(false)}>Cancel</button></div>
      </div>
    );
  }
  return (
    <div className={`hist-row${active ? ' on' : ''}${waiting ? ' attn' : ''}`} onClick={() => !editing && onOpen()}>
      {editing ? (
        <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => { if (e.key === 'Enter') { onRename(title); setEditing(false); } if (e.key === 'Escape') { setTitle(c.title); setEditing(false); } }}
          onBlur={() => { if (title.trim() && title !== c.title) onRename(title); setEditing(false); }} />
      ) : (
        <>
          <span className={`hist-ico${c.auto ? ' auto' : ''}`} title={c.auto ? 'Automatic run (read-only)' : `Runs on ${ENGINE_NAME[c.engine ?? 'claude']}`}>{waiting ? <span className="attn-mark">?</span> : working ? <span className="spinner" /> : <ChatMark c={c} size={15} />}</span>
          <div className="hist-title">{c.auto && <span className="hist-auto">Auto</span>}{c.title}</div>
          {waiting && <span className="hist-need" title="Waiting for your approval">Needs approval</span>}
          <div className="hist-meta muted small">{histTime(c.updatedAt)}</div>
          <div className="hist-actions" onClick={(e) => e.stopPropagation()}>
            <button className="icon ghost" title="Rename" onClick={() => { setTitle(c.title); setEditing(true); }}><Icon name="pencil" size={13} /></button>
            <button className="icon ghost" title="Delete" onClick={() => setConfirm(true)}><Icon name="trash" size={13} /></button>
          </div>
        </>
      )}
    </div>
  );
}

/** In place of the composer for an automatic run: it worked alone, so there is nothing to reply to. */
export function AutoReadOnly({ label, busy, onStop, onNewChat }: { label: string; busy: boolean; onStop: () => void; onNewChat?: () => void }) {
  return (
    <div className="composer auto-ro">
      <Icon name="lock" size={15} />
      <span className="small">Automatic run from the <b>{label}</b> export. Claude worked alone, without tools; this chat is read-only.</span>
      <span className="spacer" />
      {busy ? <button className="btn small-btn" onClick={onStop}>Stop</button> : onNewChat && <button className="btn small-btn" onClick={onNewChat}><Icon name="plus" size={13} /> New chat</button>}
    </div>
  );
}

function ChangeSummary({ files }: { files: Conversation['changedFiles'] }) {
  const [open, setOpen] = useState(false);
  const count = (a: string) => files.filter((f) => f.action === a).length;
  return (
    <div className="change-sum">
      <button className="linkish" onClick={() => setOpen(!open)}>
        <span className={`turn${open ? ' on' : ''}`}><Icon name="chevRight" size={14} /></span> {files.length} file{files.length > 1 ? 's' : ''} changed in this chat
        {count('created') ? ` · ${count('created')} added` : ''}{count('edited') + count('written') ? ` · ${count('edited') + count('written')} modified` : ''}{count('deleted') ? ` · ${count('deleted')} deleted` : ''}
      </button>
      <Collapse open={open}><ul>{files.map((f) => <li key={f.path} className="mono small"><span className={`chg chg-${f.action}`}>{f.action === 'created' ? 'A' : f.action === 'deleted' ? 'D' : 'M'}</span>{f.path} <span className="muted">×{f.count}</span></li>)}</ul></Collapse>
    </div>
  );
}

function RawView({ convId, sessionId, root, engine }: { convId: string; sessionId: string | null; root: string; engine: Engine }) {
  const [lines, setLines] = useState<string[]>([]);
  useEffect(() => {
    let stop = false;
    const load = () => ai.raw(convId).then((r) => !stop && setLines(r.lines)).catch(() => {});
    load();
    const t = setInterval(load, 2000);
    return () => { stop = true; clearInterval(t); };
  }, [convId]);
  const cmd = sessionId ? (engine === 'codex' ? `codex resume ${sessionId}` : `claude --resume ${sessionId}`) : null;
  return (
    <div className="raw">
      <p className="muted small">
        Advanced view: the raw {engine === 'codex' ? 'JSON-RPC exchange with the Codex app-server' : 'stream-json exchange with the Claude Code CLI'} for this conversation (secrets masked, last 400 lines).
        {cmd && <> To continue this exact session in an interactive terminal, run this from <span className="mono">{root}</span>: <code>{cmd}</code> <CopyButton text={cmd} /> (close it here first, and don't use both at once).</>}
      </p>
      <pre className="raw-log">{lines.join('\n') || '(nothing yet — the CLI starts with the first message)'}</pre>
    </div>
  );
}

function ServiceOffline({ conn, info, onRetry, onOpenSettings }: { conn: ConnState; info: string; onRetry: () => void; onOpenSettings: () => void }) {
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true); setMsg(null);
    try { const r = await startServiceFromQa(); setMsg(r.message); setTimeout(onRetry, 2500); } catch (e) { setMsg((e as Error).message); }
    setBusy(false);
  };
  if (conn !== 'offline') return <div className="ai-offline"><span className="spinner" /> Connecting to the AI Terminal service… <span className="muted small">{info}</span></div>;
  return (
    <div className="ai-offline">
      <h2>AI Terminal service is not running</h2>
      <p className="muted">The AI Terminal runs as its own local process ({SERVICE_URL}) so it survives QA app restarts. The rest of the dashboard works without it.</p>
      <div className="bug-btns">
        <button className="btn primary" disabled={busy} onClick={start}>{busy ? 'Starting…' : 'Start AI Terminal service'}</button>
        <button className="btn" onClick={onRetry}>Retry connecting</button>
        <button className="btn" onClick={onOpenSettings}>Open AI Integration</button>
      </div>
      {msg && <p className="small">{msg}</p>}
      <p className="muted small">Or start it yourself from the project folder:</p>
      <div className="n-cmd"><code>npm run ai-terminal</code><CopyButton text="npm run ai-terminal" label="Copy command" /></div>
      <p className="muted small">To let the AI Terminal also restart the QA API and UI after code changes, run the whole platform under its supervisor instead:</p>
      <div className="n-cmd"><code>npm run platform</code><CopyButton text="npm run platform" label="Copy command" /></div>
      {info && <p className="muted small">Last error: {info}</p>}
    </div>
  );
}

