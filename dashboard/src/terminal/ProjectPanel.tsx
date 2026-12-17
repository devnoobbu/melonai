import { ReactNode, useEffect, useState } from 'react';
import { usePersisted } from '../usePersisted';
import { ai, ChangedFile, CliStatus, CodexUsage, ConnState, ConversationMeta, FileEntry, Op, Project, Runtime, SessionInfo, SetupStatus, Usage } from './client';
import { CodeBlock } from './markdown';
import { Icon } from './icons';
import { Collapse } from '../Collapse';
import { KnowledgeSection } from './KnowledgePanel';
import { JiraSection } from './JiraPanel';
import { confirmDialog } from '../Dialog';

function ago(iso: string) {
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}

export function Section({ id, title, right, children, defaultOpen = true }: { id: string; title: string; right?: ReactNode; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = usePersisted(`ai.section.${id}`, defaultOpen);
  return (
    <section className="ctx-sec">
      <div className="ctx-head">
        <button className="ctx-toggle" onClick={() => setOpen(!open)}><span className={`turn${open ? ' on' : ''}`}><Icon name="chevRight" size={14} className="chev" /></span>{title}</button>
        {right}
      </div>
      <Collapse open={open}><div className="ctx-body">{children}</div></Collapse>
    </section>
  );
}

function FileNode({ entry, depth, onOpen }: { entry: FileEntry; depth: number; onOpen: (path: string) => void }) {
  const [open, setOpen] = useState(false);
  const [kids, setKids] = useState<FileEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const toggle = async () => {
    if (!entry.dir) return onOpen(entry.path);
    if (!open && !kids) { try { setKids(await ai.files(entry.path)); } catch (e) { setErr((e as Error).message); } }
    setOpen(!open);
  };
  return (
    <>
      <button className={`fnode${entry.heavy ? ' heavy' : ''}`} style={{ paddingLeft: 6 + depth * 12 }} onClick={toggle} title={entry.path}>
        <span className="fi">{entry.dir && <span className={`turn${open ? ' on' : ''}`}><Icon name="chevRight" size={12} /></span>}</span><Icon name={entry.dir ? 'folder' : 'file'} size={14} className={entry.dir ? 'fi-dir' : 'fi-file'} /><span className="fname">{entry.name}</span>
      </button>
      {err && <div className="small fail-text" style={{ paddingLeft: 18 + depth * 12 }}>{err}</div>}
      {kids && <Collapse open={open} className="fnode-kids">{kids.map((k) => <FileNode key={k.path} entry={k} depth={depth + 1} onOpen={onOpen} />)}</Collapse>}
    </>
  );
}

export function FileExplorer({ onOpen }: { onOpen: (path: string) => void }) {
  const [root, setRoot] = useState<FileEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = () => ai.files('').then(setRoot).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);
  if (err) return <p className="small fail-text">{err}</p>;
  if (!root) return <p className="muted small">Loading…</p>;
  return <div className="ftree">{root.map((e) => <FileNode key={e.path} entry={e} depth={0} onOpen={onOpen} />)}</div>;
}

export function FilePreview({ path, onClose }: { path: string; onClose: () => void }) {
  const [f, setF] = useState<{ content: string | null; note?: string; size: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { ai.file(path).then(setF).catch((e) => setErr(e.message)); }, [path]);
  const ext = path.split('.').pop() ?? '';
  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer wide" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h3 className="mono">{path}</h3><button className="icon" onClick={onClose}>✕</button></div>
        <p className="muted small">Read-only preview. Ask Claude to change it.</p>
        {err && <div className="error-bar">{err}</div>}
        {f && (f.content == null ? <p className="muted">{f.note}</p> : <CodeBlock code={f.content} lang={ext} />)}
      </aside>
    </div>
  );
}

const WINDOW_LABEL: Record<string, string> = {
  five_hour: 'Current session (5 h)', seven_day: 'Weekly · all models', seven_day_opus: 'Weekly · Opus',
  seven_day_sonnet: 'Weekly · Sonnet', seven_day_overage_included: 'Weekly · model bucket',
};
const WINDOW_ORDER = Object.keys(WINDOW_LABEL);

function resetsIn(sec: number) {
  const m = Math.max(0, Math.round((sec * 1000 - Date.now()) / 60000));
  if (m < 60) return `in ${m} min`;
  if (m < 1440) return `in ${Math.floor(m / 60)} h ${m % 60} min`;
  return 'on ' + new Date(sec * 1000).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

/** Subscription usage windows as reported by Claude Code with each reply (no extra requests). */
function UsageMeter({ usage }: { usage: Usage | null }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 60000); return () => clearInterval(t); }, []);
  const wins = Object.entries(usage?.windows ?? {}).sort(([a], [b]) => WINDOW_ORDER.indexOf(a) - WINDOW_ORDER.indexOf(b));
  if (!usage || !wins.length) return <p className="muted small">Usage appears here after Claude's next reply.</p>;
  const now = Date.now() / 1000;
  return (
    <div className="usage">
      {usage.status === 'rejected' && <p className="small"><span className="badge s-failed">limit reached</span>{usage.resetsAt ? ` · resets ${resetsIn(usage.resetsAt)}` : ''}</p>}
      {wins.map(([k, w]) => {
        const reset = w.resetsAt > 0 && w.resetsAt <= now; // window rolled over since the last report
        const pct = reset ? 0 : Math.round(w.utilization * 100);
        const level = pct >= 90 ? 'high' : pct >= 70 ? 'mid' : 'low';
        return (
          <div key={k} className="usage-row" title={w.resetsAt ? `Resets ${new Date(w.resetsAt * 1000).toLocaleString()}` : undefined}>
            <div className="kv"><span>{WINDOW_LABEL[k] ?? k}</span><b className={`usage-pct u-${level}`}>{reset ? 'reset' : `${pct}%`}</b></div>
            <div className="usage-bar"><span className={`u-${level}`} style={{ width: `${Math.min(100, pct)}%` }} /></div>
            {!reset && w.resetsAt > 0 && <div className="muted small">resets {resetsIn(w.resetsAt)}</div>}
          </div>
        );
      })}
      <div className="muted small">Updated {ago(usage.at)}</div>
    </div>
  );
}

const codexWindowLabel = (k: string, mins: number | null) =>
  mins === 300 ? 'Current session (5 h)' : mins === 10080 ? 'Weekly' : mins ? (mins % 1440 === 0 ? `${mins / 1440}-day window` : `${Math.round(mins / 60)} h window`) : k === 'primary' ? 'Short window' : 'Long window';

/** Codex plan usage as reported by the Codex CLI (session start and with each reply; no extra requests). */
function CodexUsageMeter({ usage }: { usage: CodexUsage | null }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 60000); return () => clearInterval(t); }, []);
  const wins = Object.entries(usage?.windows ?? {}).sort(([a], [b]) => a.localeCompare(b)); // primary, secondary
  if (!usage || !wins.length) return <p className="muted small">Usage appears here once a Codex chat has started.</p>;
  const now = Date.now() / 1000;
  return (
    <div className="usage">
      {wins.map(([k, w]) => {
        const reset = w.resetsAt > 0 && w.resetsAt <= now;
        const pct = reset ? 0 : Math.round(w.usedPercent);
        const level = pct >= 90 ? 'high' : pct >= 70 ? 'mid' : 'low';
        return (
          <div key={k} className="usage-row" title={w.resetsAt ? `Resets ${new Date(w.resetsAt * 1000).toLocaleString()}` : undefined}>
            <div className="kv"><span>{codexWindowLabel(k, w.windowMins)}</span><b className={`usage-pct u-${level}`}>{reset ? 'reset' : `${pct}%`}</b></div>
            <div className="usage-bar"><span className={`u-${level}`} style={{ width: `${Math.min(100, pct)}%` }} /></div>
            {!reset && w.resetsAt > 0 && <div className="muted small">resets {resetsIn(w.resetsAt)}</div>}
          </div>
        );
      })}
      <div className="muted small">Updated {ago(usage.at)}</div>
    </div>
  );
}

const SVC_STATUS =(up: boolean, managed: boolean) => (up ? (managed ? 'running · managed' : 'running · not managed') : 'not running');

export function ProjectPanel({ conn, setup, codexCli, runtime, project, sessions, conversations, ops, usage, codexUsage, changedFiles, onRefresh, onOpenSettings, onOpenConv, onReconnect, onAsk }: {
  conn: ConnState; setup: SetupStatus | null; codexCli: CliStatus | null; runtime: Runtime | null; project: Project | null; usage: Usage | null; codexUsage: CodexUsage | null;
  sessions: Record<string, SessionInfo>; conversations: ConversationMeta[]; ops: Op[]; changedFiles: ChangedFile[];
  onRefresh: () => void; onOpenSettings: () => void; onOpenConv: (id: string) => void; onReconnect: () => void; onAsk: (text: string) => void;
}) {
  const [preview, setPreview] = useState<string | null>(null);
  const [restartMsg, setRestartMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const restart = async (service: string, label: string) => {
    setBusy(service); setRestartMsg(null);
    try {
      let r = await ai.restart(service);
      if (r.outcome === 'confirm') {
        if (!(await confirmDialog({ title: `Restart the ${label}?`, message: r.message, confirmLabel: 'Restart' }))) { setBusy(null); return; }
        r = await ai.restart(service, true);
      }
      setRestartMsg(r.message);
    } catch (e) { setRestartMsg((e as Error).message); }
    setBusy(null);
    onRefresh();
  };

  const working = Object.entries(sessions).filter(([, s]) => s.status !== 'idle');
  const runningOps = ops.filter((o) => o.status === 'running');
  const cli = setup?.cli;

  return (
    <aside className="ctx">
      <KnowledgeSection conn={conn} onAsk={onAsk} />

      <Section id="repo" title="Project context" right={<button className="icon ghost" title="Refresh" onClick={onRefresh}><Icon name="refresh" size={14} /></button>}>
        {project ? (
          <>
            <div className="kv"><span>Repository</span><b>{project.name}</b></div>
            <div className="kv"><span>Working directory</span><span className="mono small wrap">{project.root}</span></div>
            <div className="kv"><span>Branch</span>{project.git.isRepo ? <span className="branch"><Icon name="branch" size={13} />{project.git.branch}</span> : <span className="muted small">not a Git repository</span>}</div>
            {project.git.isRepo && <div className="kv"><span>Uncommitted</span><span>{project.git.changes.length} file(s)</span></div>}
            {project.git.changes.slice(0, 12).map((c) => <div key={c.path} className="mono small file-row"><span className="gst">{c.status}</span>{c.path}</div>)}
          </>
        ) : <p className="muted small">{conn === 'online' ? 'Loading…' : 'Service offline'}</p>}
      </Section>

      <JiraSection onAsk={onAsk} />

      <Section id="claude" title="Claude Code">
        <div className="kv"><span>Service</span>
          {conn === 'online' ? <span className="badge s-passed">connected</span> : conn === 'offline' ? <span className="badge s-failed">offline</span> : <span className="badge s-running">{conn}</span>}
        </div>
        {conn === 'offline' && <button className="btn small-btn" onClick={onReconnect}>Reconnect</button>}
        {cli && (
          <>
            <div className="kv"><span>CLI</span>{cli.installed && cli.launches ? <span>v{cli.version}</span> : <span className="badge s-failed">{cli.installed ? 'cannot start' : 'not installed'}</span>}</div>
            <div className="kv"><span>Login</span>{cli.auth ? (cli.auth.loggedIn ? <span>{cli.auth.method}{cli.auth.subscriptionType ? ` · ${cli.auth.subscriptionType}` : ''}</span> : <span className="badge s-failed">not logged in</span>) : <span className="muted small">unknown</span>}</div>
          </>
        )}
        <div className="field-label usage-head">Plan usage</div>
        <UsageMeter usage={usage} />
        <button className="btn small-btn" onClick={onOpenSettings}>Setup Manager</button>
      </Section>

      <Section id="codex" title="Codex">
        {codexCli ? (
          <>
            <div className="kv"><span>CLI</span>{codexCli.installed && codexCli.launches ? <span>v{codexCli.version}</span> : <span className="badge s-failed">{codexCli.installed ? 'cannot start' : 'not installed'}</span>}</div>
            {codexCli.installed && codexCli.launches && <div className="kv"><span>Login</span>{codexCli.auth ? (codexCli.auth.loggedIn ? <span>{codexCli.auth.method}{codexUsage?.planType ? ` · ${codexUsage.planType}` : ''}</span> : <span className="badge s-failed">not logged in</span>) : <span className="muted small">unknown</span>}</div>}
          </>
        ) : <p className="muted small">{conn === 'online' ? 'Checking…' : 'Service offline'}</p>}
        <div className="field-label usage-head">Plan usage</div>
        <CodexUsageMeter usage={codexUsage} />
        <button className="btn small-btn" onClick={onOpenSettings}>Codex Setup Manager</button>
      </Section>

      <Section id="services" title="Services">
        {runtime ? (
          <>
            {runtime.services.map((s) => (
              <div key={s.name} className="svc">
                <div className="kv"><b>{s.label}</b><span className={`dot ${s.up ? 'up' : 'down'}`} /></div>
                <div className="muted small">:{s.port} · {SVC_STATUS(s.up, s.managed)}</div>
                {s.managed && <button className="btn small-btn" disabled={!!busy} onClick={() => restart(s.name, s.label)}>{busy === s.name ? 'Restarting…' : 'Restart'}</button>}
              </div>
            ))}
            {!runtime.supervisor && <p className="muted small">The supervisor is not running, so nothing can be restarted from here. Start with <code>npm run platform</code> to let the Melon Chat restart the QA app.</p>}
            {runtime.activeAutomationRunId && <p className="small"><span className="badge s-running">automation run #{runtime.activeAutomationRunId}</span></p>}
            {restartMsg && <p className="small">{restartMsg}</p>}
          </>
        ) : <p className="muted small">—</p>}
      </Section>

      <Section id="ops" title={`Active operations${working.length + runningOps.length ? ` (${working.length + runningOps.length})` : ''}`}>
        {!working.length && !runningOps.length && <p className="muted small">Nothing running.</p>}
        {working.map(([id, s]) => {
          const c = conversations.find((x) => x.id === id);
          return <button key={id} className="op-row" onClick={() => onOpenConv(id)}><span className="spinner" /> {c?.title ?? id} <span className="muted small">· {s.status}{s.pid ? ` · pid ${s.pid}` : ''}</span></button>;
        })}
        {runningOps.map((o) => <div key={o.id} className="op-row"><span className="spinner" /> {o.title}</div>)}
      </Section>

      {changedFiles.length > 0 && (
        <Section id="changed" title={`Changed in this chat (${changedFiles.length})`}>
          {changedFiles.map((f) => (
            <button key={f.path} className="file-row link" onClick={() => setPreview(f.path)}>
              <span className={`chg chg-${f.action}`}>{f.action === 'created' ? 'A' : f.action === 'deleted' ? 'D' : 'M'}</span><span className="mono small">{f.path}</span>
            </button>
          ))}
        </Section>
      )}

      <Section id="recent" title="Recent changes">
        {project?.recent.map((f) => (
          <button key={f.path} className="recent-row" onClick={() => setPreview(f.path)} title={`${f.path}
${new Date(f.mtime).toLocaleString()}`}>
            <span className="recent-ico"><Icon name="file" size={15} /></span>
            <span className="recent-name"><b>{f.path.split('/').pop()}</b><span className="muted small">{f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : 'project root'}</span></span>
            <span className="muted small">{ago(f.mtime)}</span>
          </button>
        )) ?? <p className="muted small">—</p>}
      </Section>

      <Section id="files" title="File explorer" defaultOpen={false}>
        {conn === 'online' ? <FileExplorer onOpen={setPreview} /> : <p className="muted small">Service offline</p>}
      </Section>

      {preview && <FilePreview path={preview} onClose={() => setPreview(null)} />}
    </aside>
  );
}
