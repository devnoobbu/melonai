import { useMemo, useState } from 'react';
import { Item, NoticeAction, NoticeLevel } from './client';
import { CodeBlock, CopyButton, Markdown } from './markdown';
import { Icon } from './icons';
import { Collapse } from '../Collapse';

const rel = (p: unknown, root: string) => {
  const s = String(p ?? '');
  const norm = (x: string) => x.replace(/\\/g, '/').toLowerCase();
  return root && norm(s).startsWith(norm(root) + '/') ? s.slice(root.length + 1).replace(/\\/g, '/') : s.replace(/\\/g, '/');
};

// ---- line diff (LCS) for Edit / MultiEdit / Write previews ----

type DiffLine = { t: ' ' | '+' | '-'; s: string };
export function lineDiff(a: string, b: string): DiffLine[] {
  const x = a === '' ? [] : a.split('\n'), y = b === '' ? [] : b.split('\n');
  if (x.length * y.length > 250_000) return [...x.map((s) => ({ t: '-' as const, s })), ...y.map((s) => ({ t: '+' as const, s }))];
  const n = x.length, m = y.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { out.push({ t: ' ', s: x[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ t: '-', s: x[i++] });
    else out.push({ t: '+', s: y[j++] });
  }
  while (i < n) out.push({ t: '-', s: x[i++] });
  while (j < m) out.push({ t: '+', s: y[j++] });
  return out;
}

export function Diff({ before, after, max = 400 }: { before: string; after: string; max?: number }) {
  const lines = useMemo(() => lineDiff(before, after), [before, after]);
  const added = lines.filter((l) => l.t === '+').length, removed = lines.filter((l) => l.t === '-').length;
  return (
    <div className="diff">
      <div className="diff-stat"><span className="add">+{added}</span> <span className="del">−{removed}</span></div>
      <pre>{lines.slice(0, max).map((l, i) => <div key={i} className={l.t === '+' ? 'add' : l.t === '-' ? 'del' : ''}><span className="gut">{l.t}</span>{l.s || ' '}</div>)}
        {lines.length > max && <div className="muted">… {lines.length - max} more lines</div>}</pre>
    </div>
  );
}

/** A unified diff as Codex reports it for a file change (+/- lines), coloured like the Edit previews. */
function PatchView({ path, kind, diff }: { path: string; kind: string; diff: string }) {
  const lines = diff.split('\n').filter((l) => !/^(---|\+\+\+) /.test(l));
  const added = lines.filter((l) => l.startsWith('+')).length, removed = lines.filter((l) => l.startsWith('-')).length;
  return (
    <div className="diff">
      <div className="diff-stat"><span className="mono">{kind} {path}</span> <span className="add">+{added}</span> <span className="del">−{removed}</span></div>
      {diff && <pre>{lines.slice(0, 400).map((l, i) => <div key={i} className={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : ''}>{l || ' '}</div>)}</pre>}
    </div>
  );
}

function FileChangePreview({ name, input }: { name: string; input: any }) {
  if (name === 'ApplyPatch' && Array.isArray(input.changes)) return <>{input.changes.map((c: any, i: number) => <PatchView key={i} path={String(c.path ?? '')} kind={String(c.kind ?? '')} diff={String(c.diff ?? '')} />)}</>;
  if (name === 'Edit') return <Diff before={String(input.old_string ?? '')} after={String(input.new_string ?? '')} />;
  if (name === 'MultiEdit' && Array.isArray(input.edits)) return <>{input.edits.map((e: any, i: number) => <Diff key={i} before={String(e.old_string ?? '')} after={String(e.new_string ?? '')} />)}</>;
  if (name === 'Write') return <Diff before="" after={String(input.content ?? '')} max={200} />;
  return null;
}

// ---- tool calls ----

// Shell / ApplyPatch / ViewImage are Codex's commands, file changes and image views.
const SHELLS = ['Bash', 'PowerShell', 'Shell'];
const FILE_CHANGES = ['Edit', 'MultiEdit', 'Write', 'ApplyPatch'];
const TOOL_ICON: Record<string, string> = { Shell: 'terminal', ApplyPatch: 'pencil', ViewImage: 'file', Bash: 'terminal', PowerShell: 'terminal', Read: 'file', Edit: 'pencil', MultiEdit: 'pencil', Write: 'file', Glob: 'search', Grep: 'search', WebFetch: 'search', WebSearch: 'search', Task: 'chat', Agent: 'chat', TodoWrite: 'flag', NotebookEdit: 'pencil' };

export function toolSummary(name: string, input: any, root: string): string {
  if (!input) return '';
  if (SHELLS.includes(name)) return input.description ? `${input.description}` : String(input.command ?? '');
  if (name === 'ApplyPatch') return (input.changes ?? []).map((c: any) => rel(c.path, root)).join(', ');
  if (name === 'ViewImage') return rel(input.file_path, root);
  if (['Read', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit'].includes(name)) return rel(input.file_path ?? input.notebook_path, root);
  if (name === 'Glob') return String(input.pattern ?? '');
  if (name === 'Grep') return `${input.pattern ?? ''}${input.path ? ` in ${rel(input.path, root)}` : ''}`;
  if (name === 'WebFetch') return String(input.url ?? '');
  if (name === 'WebSearch') return String(input.query ?? '');
  if (name === 'Task' || name === 'Agent') return String(input.description ?? '');
  if (name === 'TodoWrite') return `${(input.todos ?? []).length} tasks`;
  if (name === 'mcp__platform__restart_service') return `restart ${input.service}`;
  if (name === 'mcp__platform__notify_user') return String(input.title ?? '');
  const first = Object.values(input).find((v) => typeof v === 'string') as string | undefined;
  return first ? first.slice(0, 120) : '';
}

const prettyName = (n: string) => n.startsWith('mcp__platform__') ? `Platform · ${n.slice(15).replace(/_/g, ' ')}` : n.startsWith('mcp__') ? n.slice(5).replace(/__/g, ' · ') : n;

export function ToolCard({ item, root }: { item: Extract<Item, { kind: 'tool' }>; root: string }) {
  const isFile = FILE_CHANGES.includes(item.name);
  const isShell = SHELLS.includes(item.name);
  const [open, setOpen] = useState(false);
  // A command started in the background "finishes" at once; what matters to the user is whether the work itself still runs.
  const bg = item.status === 'done' ? item.background : undefined;
  const status = bg === 'running' ? 'running' : bg && bg !== 'completed' ? 'error' : item.status;
  const statusLabel = bg ? (bg === 'running' ? 'running in background' : bg === 'completed' ? 'done (background)' : `background ${bg}`)
    : { running: 'running', done: 'done', error: 'error', denied: 'rejected' }[item.status];
  return (
    <div className={`tool-card t-${status}${item.parent ? ' nested' : ''}`}>
      <button className="tool-head" onClick={() => setOpen(!open)}>
        <span className="tool-icon"><Icon name={TOOL_ICON[item.name] ?? 'gear'} size={14} /></span>
        <span className="tool-name">{prettyName(item.name)}</span>
        <span className="tool-sum">{toolSummary(item.name, item.input, root)}</span>
        <span className={`tool-status st-${status}`}>{status === 'running' && <span className="spinner" />}{statusLabel}</span>
        <span className={`turn${open ? ' on' : ''}`}><Icon name="chevRight" size={14} className="chev" /></span>
      </button>
      {/* A finished file change always shows its diff; expanding adds the details below it. */}
      {isFile && item.status === 'done' && <div className="tool-body"><FileChangePreview name={item.name} input={item.input} /></div>}
      <Collapse open={open}>
        <div className="tool-body">
          {isShell && <CodeBlock code={String(item.input?.command ?? '')} lang={item.name === 'PowerShell' ? 'powershell' : 'bash'} />}
          {isFile && item.status !== 'done' && <FileChangePreview name={item.name} input={item.input} />}
          {item.name === 'TodoWrite' && Array.isArray(item.input?.todos) && (
            <ul className="todos">{item.input.todos.map((t: any, i: number) => <li key={i} className={`todo-${t.status}`}>{t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '◐' : '☐'} {t.content}</li>)}</ul>
          )}
          {!isShell && !isFile && item.name !== 'TodoWrite' && <CodeBlock code={JSON.stringify(item.input, null, 2)} lang="json" maxHeight={240} />}
          {item.result !== undefined && (
            <>
              <div className="field-label">{item.status === 'error' ? 'Error' : item.status === 'denied' ? 'Rejected' : 'Output'}</div>
              <pre className={`tool-out${item.status === 'error' ? ' err' : ''}`}>{item.result || '(no output)'}</pre>
            </>
          )}
        </div>
      </Collapse>
    </div>
  );
}

// ---- permission requests (incl. questions and plan approval) ----

export function PermissionCard({ item, root, onDecide }: {
  item: Extract<Item, { kind: 'permission' }>; root: string;
  onDecide: (decision: 'allow' | 'allowAlways' | 'deny', extra?: { message?: string; answers?: Record<string, string> }) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const pending = item.status === 'pending';
  const go = async (d: 'allow' | 'allowAlways' | 'deny', extra?: { message?: string; answers?: Record<string, string> }) => {
    setBusy(true); setErr(null);
    try { await onDecide(d, extra); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const input = item.input ?? {};
  const isQuestion = item.toolName === 'AskUserQuestion' && Array.isArray(input.questions);
  const isPlan = item.toolName === 'ExitPlanMode';
  const done = { approved: '✓ Approved', rejected: '✕ Rejected', expired: 'No longer waiting', pending: '' }[item.status];

  return (
    <div className={`perm-card${pending ? ' pending' : ''}`}>
      <div className="perm-title">
        <span className="badge s-blocked">{isQuestion ? 'Question' : isPlan ? 'Plan approval' : 'Approval required'}</span>
        <b>{isQuestion ? 'Claude has a question' : isPlan ? 'Claude finished planning' : item.toolName === 'Shell' ? 'Codex wants to run a command' : item.toolName === 'ApplyPatch' ? 'Codex wants to change files' : `Claude wants to use ${prettyName(item.toolName)}`}</b>
        {!pending && <span className="muted small">{done}</span>}
      </div>
      {item.description && !isQuestion && <p className="small">{item.description}</p>}
      {item.reason && !isQuestion && <p className="muted small">{item.reason}</p>}
      {isPlan && <div className="plan"><Markdown text={String(input.plan ?? '')} /></div>}
      {isQuestion && input.questions.map((q: any) => (
        <div key={q.question} className="question">
          <div><b>{q.question}</b></div>
          {(q.options ?? []).map((o: any) => (
            <label key={o.label} className="q-opt">
              <input type="radio" name={item.id + q.question} disabled={!pending} checked={answers[q.question] === o.label} onChange={() => setAnswers({ ...answers, [q.question]: o.label })} />
              <span><b>{o.label}</b>{o.description ? <span className="muted small"> — {o.description}</span> : null}</span>
            </label>
          ))}
          {pending && <input className="q-other" placeholder="Or type your own answer" value={!q.options?.some((o: any) => o.label === answers[q.question]) ? answers[q.question] ?? '' : ''} onChange={(e) => setAnswers({ ...answers, [q.question]: e.target.value })} />}
        </div>
      ))}
      {!isQuestion && !isPlan && (
        SHELLS.includes(item.toolName) ? <CodeBlock code={String(input.command ?? '')} lang={item.toolName === 'PowerShell' ? 'powershell' : 'bash'} />
          : item.toolName === 'ApplyPatch' ? <FileChangePreview name={item.toolName} input={input} />
          : ['Edit', 'MultiEdit', 'Write'].includes(item.toolName) ? <><div className="mono small">{rel(input.file_path, root)}</div><FileChangePreview name={item.toolName} input={input} /></>
            : <CodeBlock code={JSON.stringify(input, null, 2)} lang="json" maxHeight={220} />
      )}
      {pending && (
        <>
          {!isQuestion && <input className="perm-msg" placeholder="Optional: tell Claude why you reject it / what to do instead" value={msg} onChange={(e) => setMsg(e.target.value)} />}
          <div className="bug-btns">
            {isQuestion
              ? <button className="btn primary small-btn" disabled={busy || input.questions.some((q: any) => !answers[q.question])} onClick={() => go('allow', { answers })}>Send answer</button>
              : <button className="btn primary small-btn" disabled={busy} onClick={() => go('allow')}>{isPlan ? 'Approve plan' : 'Approve'}</button>}
            {item.canAlways && !isQuestion && !isPlan && <button className="btn small-btn" disabled={busy} onClick={() => go('allowAlways')} title="Allow similar actions for the rest of this session (not saved to any settings file)">Always allow (this session)</button>}
            <button className="btn danger small-btn" disabled={busy} onClick={() => go('deny', { message: msg || (isPlan ? 'Keep planning; do not start yet.' : undefined) })}>{isPlan ? 'Keep planning' : isQuestion ? 'Skip' : 'Reject'}</button>
          </div>
        </>
      )}
      {err && <p className="small fail-text">{err}</p>}
    </div>
  );
}

// ---- notices (info / success / warning / approval / error / manual action) ----

const LEVEL_ICON: Record<NoticeLevel, string> = { info: 'ℹ', success: '✓', warning: '⚠', approval: '⏸', error: '✕', manual: '✋' };
const LEVEL_LABEL: Record<NoticeLevel, string> = { info: 'Information', success: 'Success', warning: 'Warning', approval: 'Approval required', error: 'Error', manual: 'Manual action required' };

export function NoticeCard({ n, onAction, compact }: {
  n: { id: string; level: NoticeLevel; title: string; body: string; steps?: string[]; commands?: string[]; actions?: NoticeAction[]; resolved?: string | null };
  onAction: (action: string, args?: Record<string, unknown>) => Promise<unknown>; compact?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (a: string, args?: Record<string, unknown>) => {
    setBusy(true); setErr(null);
    try { await onAction(a, args); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  // Banner notices (compact) can always be closed; in-chat ones only when they wait on the user.
  const sticky = compact || ['approval', 'manual', 'error', 'warning'].includes(n.level);
  return (
    <div className={`notice n-${n.level}${n.resolved ? ' resolved' : ''}${compact ? ' compact' : ''}`}>
      <div className="notice-head">
        <span className="n-icon">{LEVEL_ICON[n.level]}</span>
        <div className="n-title"><span className="n-kind">{LEVEL_LABEL[n.level]}</span><b>{n.title}</b></div>
        {!n.resolved && sticky && <button className="icon" title="Dismiss" disabled={busy} onClick={() => run('dismiss')}>✕</button>}
      </div>
      {n.body && <div className="n-body pre">{n.body}</div>}
      {n.steps && n.steps.length > 0 && <ol className="n-steps">{n.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>}
      {n.commands && n.commands.length > 0 && n.commands.map((c) => (
        <div key={c} className="n-cmd"><code>{c}</code><CopyButton text={c} label="Copy command" /></div>
      ))}
      {!n.resolved && n.actions && n.actions.length > 0 && (
        <div className="bug-btns">{n.actions.map((a) => (
          <button key={a.label} className={`btn small-btn${a.kind === 'primary' ? ' primary' : a.kind === 'danger' ? ' danger' : ''}`} disabled={busy} onClick={() => run(a.action, a.args)}>{a.label}</button>
        ))}</div>
      )}
      {n.resolved && <div className="muted small">{n.resolved}</div>}
      {err && <p className="small fail-text">{err}</p>}
    </div>
  );
}

export function ResultLine({ item }: { item: Extract<Item, { kind: 'result' }> }) {
  const secs = (item.durationMs / 1000).toFixed(1);
  const bg = item.ok && item.background ? item.background : 0;
  return (
    <div className={`result-line${item.ok ? '' : ' bad'}${bg ? ' bg' : ''}`}>
      {bg ? '◐' : item.ok ? '✓' : '✕'} {bg ? `Reply finished, ${bg} background task${bg === 1 ? '' : 's'} left running` : item.ok ? 'Finished' : 'Stopped with an error'} in {secs}s · {item.turns} step{item.turns === 1 ? '' : 's'}
      {item.model ? ` · ${item.model}` : ''}
      {item.costUsd != null && item.costUsd > 0 ? <span title="Estimated API-equivalent cost reported by Claude Code; with a subscription this counts towards your plan's usage, not a bill"> · ≈${item.costUsd.toFixed(4)} usage</span> : null}
      {!item.ok && item.text && <div className="small">{item.text}</div>}
    </div>
  );
}
