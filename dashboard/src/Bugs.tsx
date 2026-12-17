import { withProject } from './project';
import { usePersisted } from './usePersisted';
import { useEffect, useState } from 'react';
import { api, Bug, JiraIssue } from './api';
import { AiAssist } from './Ai';
import { Collapse } from './Collapse';
import { statusLabel } from './status';

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // clipboard API unavailable (non-secure origin): fall back to a hidden textarea
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

function CopyButton({ label = 'Copy', onCopy, primary }: { label?: string; onCopy: () => Promise<void>; primary?: boolean }) {
  const [state, setState] = useState<'idle' | 'done' | 'fail'>('idle');
  const click = async () => {
    try { await onCopy(); setState('done'); } catch { setState('fail'); }
    setTimeout(() => setState('idle'), 1500);
  };
  return (
    <button className={'btn small-btn' + (primary ? ' primary' : '')} onClick={click}>
      {state === 'done' ? '✓ Copied' : state === 'fail' ? 'Copy failed' : label}
    </button>
  );
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="bug-field">
      <div className="field-label">{label}</div>
      <div className="pre">{children}</div>
    </div>
  );
}

async function copyImage(url: string) {
  const blob = await (await fetch(url)).blob();
  await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })]);
}

const RESULTS = ['Passed', 'Failed', 'Blocked'];

/** Set or correct the result of a test case (executed or not) and leave an optional comment on it. */
export function ResultEditor({ id, status, comment, overridden, neverRun, onSaved }: {
  id: string; status: string; comment: string; overridden?: boolean; neverRun?: boolean; onSaved: () => void | Promise<void>;
}) {
  const [value, setValue] = useState(status);
  const [text, setText] = useState(comment);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setValue(status); setText(comment); }, [id, status, comment]);
  const dirty = value !== status || text.trim() !== comment.trim();
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setErr(null);
    try { await fn(); await onSaved(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="bug-field">
      <div className="bug-field-head">
        <span className="field-label">Test case result &amp; comment</span>
        <select value={value} onChange={(e) => setValue(e.target.value)} disabled={busy}>
          {!RESULTS.includes(status) && <option disabled value={status}>{statusLabel(status)}</option>}
          {RESULTS.map((s) => <option key={s}>{s}</option>)}
        </select>
      </div>
      <textarea rows={3} placeholder="Comment for this test case (e.g. why it is blocked and not a bug)…" value={text} onChange={(e) => setText(e.target.value)} disabled={busy} />
      <div className="bug-btns">
        <button className="btn small-btn primary" disabled={busy || !dirty || !RESULTS.includes(value)} onClick={() => run(() => api.setResult(id, value, text))}>Save</button>
        {overridden && <button className="btn small-btn" disabled={busy} onClick={() => run(() => api.resetResult(id))}>{neverRun ? 'Back to Not executed' : 'Back to automation result'}</button>}
      </div>
      {RESULTS.includes(status) && status !== 'Passed' && <AiAssist id={id} onApply={(c, st) => { setText(c); if (st) setValue(st); }} />}
      {overridden && <p className="muted small">{neverRun ? 'The status was set manually (the case has not been executed).' : 'The result was corrected manually.'} Running the test case again replaces it with the new automation result.</p>}
      {!RESULTS.includes(status) && <p className="muted small">No run needed: pick a status and save. The comment is optional.</p>}
      {err && <p className="small" style={{ color: 'var(--fail)' }}>{err}</p>}
    </div>
  );
}

// The board's Bug tickets, loaded once per page visit to suggest keys while typing. `note` explains an empty list.
type BugOptions = { issues: JiraIssue[]; note: string };
let boardBugs: Promise<BugOptions> | null = null;
const loadBoardBugs = () => (boardBugs ??= api.jiraBugs()
  .then((l) => ({ issues: l.issues, note: l.issues.length ? `${l.issues.length}${l.truncated ? '+' : ''} Jira bug ticket${l.issues.length === 1 ? '' : 's'} on ${l.boardName || 'the board'}: type to search by key or summary` : `No Bug tickets on ${l.boardName || 'the board'}` }))
  .catch((e) => { boardBugs = null; return { issues: [], note: `Jira bug list unavailable: ${(e as Error).message}` }; }));

/** Link the bug to its Jira ticket (key or pasted link), show the ticket's live status, change or remove the link. */
function JiraLink({ bug, onChange }: { bug: Bug; onChange: () => void | Promise<void> }) {
  const [editing, setEditing] = useState(!bug.jiraKey);
  const [text, setText] = useState(bug.jiraKey ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [issue, setIssue] = useState<JiraIssue | null>(null);
  const [options, setOptions] = useState<BugOptions>({ issues: [], note: '' });
  useEffect(() => { setEditing(!bug.jiraKey); setText(bug.jiraKey ?? ''); setIssue(null); }, [bug.jiraKey]);
  useEffect(() => {
    if (!bug.jiraKey) return;
    let live = true;
    api.jiraIssue(bug.jiraKey).then((i) => live && setIssue(i)).catch(() => {}); // Jira not set up / unreachable: show the key only
    return () => { live = false; };
  }, [bug.jiraKey]);
  const save = async (key: string) => {
    setBusy(true); setErr(null);
    try { await api.setBugJira(bug.id, key); await onChange(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const listId = `jira-opts-${bug.id}`;
  const url = issue?.url ?? bug.jiraUrl;
  return (
    <div className="bug-field">
      <div className="bug-field-head">
        <span className="field-label">Jira ticket</span>
        {bug.jiraKey && !editing && (
          <span className="bug-btns">
            <button className="btn small-btn" disabled={busy} onClick={() => setEditing(true)}>Change</button>
            <button className="btn small-btn" disabled={busy} onClick={() => save('')}>Unlink</button>
          </span>
        )}
      </div>
      {bug.jiraKey && !editing ? (
        <div className="jira-link">
          {url ? <a className="mono" href={url} target="_blank" rel="noreferrer">{bug.jiraKey} ↗</a> : <span className="mono">{bug.jiraKey}</span>}
          {issue && <span className={'badge jira-' + (issue.statusCategory || 'new')}>{issue.status}</span>}
          {issue && <span className="muted">{issue.summary}</span>}
        </div>
      ) : (
        <form className="jira-form" onSubmit={(e) => { e.preventDefault(); if (text.trim()) save(text); }}>
          <input list={listId} placeholder="Jira issue key (e.g. PROJ-123) or paste the issue link…" value={text} disabled={busy}
            onChange={(e) => setText(e.target.value)} onFocus={() => loadBoardBugs().then(setOptions)} />
          <datalist id={listId}>
            {options.issues.map((i) => <option key={i.key} value={i.key}>{`${i.summary} (${i.status})`}</option>)}
          </datalist>
          <button className="btn small-btn primary" type="submit" disabled={busy || !text.trim()}>Link ticket</button>
          {bug.jiraKey && <button className="btn small-btn" type="button" disabled={busy} onClick={() => { setEditing(false); setText(bug.jiraKey ?? ''); setErr(null); }}>Cancel</button>}
        </form>
      )}
      {editing && options.note && <p className="muted small">{options.note}</p>}
      {err &&<p className="small" style={{ color: 'var(--fail)' }}>{err}</p>}
    </div>
  );
}

function BugCard({ bug, open, onToggle, onChange }: { bug: Bug; open: boolean; onToggle: () => void; onChange: () => void | Promise<void> }) {
  const shot = bug.screenshot ? withProject(`/artifacts/${bug.screenshot}`) : null;
  return (
    <article className="bug">
      <label className="filed-check" title="Tick when you have already created this bug ticket">
        <input type="checkbox" checked={bug.filed} onChange={async (e) => { await api.setBugFiled(bug.id, e.target.checked); await onChange(); }} />
        {bug.filed ? 'Ticket created' : 'Ticket not created yet'}
      </label>
      <div className="muted small"><span className="mono">{bug.id}</span> · {bug.module} · found in run #{bug.runId} · <span className={'badge s-' + bug.status.toLowerCase()}>{bug.status}</span>{bug.comment ? ' · has comment' : ''}
        {bug.jiraKey && <> · Jira {bug.jiraUrl ? <a className="mono" href={bug.jiraUrl} target="_blank" rel="noreferrer">{bug.jiraKey} ↗</a> : <span className="mono">{bug.jiraKey}</span>}</>}</div>

      <div className="bug-field-head">
        <button className="icon" aria-expanded={open} title={open ? 'Collapse' : 'Expand'} onClick={onToggle}><span className={`turn${open ? ' on' : ''}`}>▸</span></button>
        <h2 className="bug-title" onClick={onToggle}>{bug.title}</h2>
        <CopyButton primary label="Copy title" onCopy={() => copyText(bug.title)} />
      </div>
      <Collapse open={open}>
      <JiraLink bug={bug} onChange={onChange} />
      <ResultEditor id={bug.id} status={bug.status} comment={bug.comment} overridden={bug.overridden} onSaved={onChange} />

      <div className="bug-field">
        <div className="bug-field-head">
          <span className="field-label">Body</span>
          <span className="bug-btns">
            <CopyButton label="Copy for ChatGPT / Gemini" onCopy={() => copyText(bug.aiText)} />
            <CopyButton primary label="Copy body" onCopy={() => copyText(bug.body)} />
          </span>
        </div>
        <pre className="body-text">{bug.body}</pre>
      </div>

      <div className="bug-field">
        <div className="bug-field-head">
          <span className="field-label">Evidence (image)</span>
          {shot && <CopyButton primary label="Copy image" onCopy={() => copyImage(shot)} />}
        </div>
        {shot
          ? <img className="shot" src={shot} alt={`Failure screenshot for ${bug.id}`} />
          : <p className="muted">No screenshot was captured for this failure.</p>}
      </div>

      <details>
        <summary>Raw automation error (for developers)</summary>
        <pre className="err">{bug.observed}</pre>
      </details>
      </Collapse>
    </article>
  );
}

function ticketMatch(b: Bug, f: string) {
  switch (f) {
    case 'pending': return !b.filed;
    case 'created': return b.filed;
    case 'jira': return !!b.jiraKey;
    case 'nojira': return !b.jiraKey;
    default: return true;
  }
}

export default function BugsPage({ refreshKey, onChanged }: { refreshKey: unknown; onChanged: () => void | Promise<void> }) {
  const [bugs, setBugs] = useState<Bug[] | null>(null);
  const [q, setQ] = usePersisted('bugs.q', '');
  const [moduleF, setModuleF] = usePersisted('bugs.module', '');
  const [filedF, setFiledF] = usePersisted('bugs.filed', '');
  const [resultF, setResultF] = usePersisted('bugs.result', '');
  // Every bug starts collapsed; only the ones the user opens are tracked.
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const load = () => api.bugs().then(setBugs).catch(() => setBugs([]));
  useEffect(() => { load(); }, [refreshKey]);

  if (!bugs) return <p className="muted">Loading…</p>;
  const needle = q.trim().toLowerCase();
  const modules = [...new Set(bugs.map((b) => b.module))].sort();
  const shown = bugs.filter((b) => (!moduleF || b.module === moduleF) && (!resultF || b.status === resultF) && ticketMatch(b, filedF) && (!needle || `${b.id} ${b.title} ${b.jiraKey ?? ''}`.toLowerCase().includes(needle)));

  return (
    <div>
      <div className="filters">
        <input placeholder="Search bug by test case ID, title or Jira key…" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={moduleF} onChange={(e) => setModuleF(e.target.value)}>
          <option value="">All modules</option>
          {modules.map((m) => <option key={m}>{m}</option>)}
        </select>
        <select value={resultF} onChange={(e) => setResultF(e.target.value)}>
          <option value="">All results</option>
          {RESULTS.map((r) => <option key={r}>{r}</option>)}
        </select>
        <select value={filedF} onChange={(e) => setFiledF(e.target.value)}>
          <option value="">All (created or not)</option>
          <option value="pending">Ticket not created</option>
          <option value="created">Ticket created</option>
          <option value="jira">Linked to a Jira ticket</option>
          <option value="nojira">Not linked to Jira</option>
        </select>
        <button className="btn" onClick={() => setExpanded(new Set())}>Collapse all</button>
        <button className="btn" onClick={() => setExpanded(new Set(bugs.map((b) => b.id)))}>Expand all</button>
        <span className="muted">{shown.length} bug{shown.length === 1 ? '' : 's'} (failed in the latest run) · {bugs.filter((b) => b.filed).length} of {bugs.length} tickets created · {bugs.filter((b) => b.jiraKey).length} linked to Jira</span>
      </div>
      {!shown.length && <p className="empty">No bugs match.</p>}
      <div className="bug-list">
        {shown.map((b) => (
          <BugCard key={b.id} bug={b} onChange={async () => { await onChanged(); await load(); }} open={expanded.has(b.id)}
            onToggle={() => setExpanded((c) => { const n = new Set(c); n.has(b.id) ? n.delete(b.id) : n.add(b.id); return n; })} />
        ))}
      </div>
    </div>
  );
}
