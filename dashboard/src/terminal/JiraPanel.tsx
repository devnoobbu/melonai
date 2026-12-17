// "Jira board": the issues of the board chosen in Settings → Jira connection (read-only). An issue can be imported into
// User stories (story + acceptance criteria, split with the same parser as "Paste to fill") or handed to Claude.
import { ReactNode, useEffect, useMemo, useState } from 'react';
import { api, JiraIssue, JiraIssueList, JiraSettings, JiraSprintGroup, UserStory } from '../api';
import { Collapse } from '../Collapse';
import { usePersisted } from '../usePersisted';
import { parseStoryText } from '../storyParse';
import { Icon } from './icons';
import { Section } from './ProjectPanel';

const STATUS_CLASS: Record<string, string> = { done: 's-passed', indeterminate: 's-running', new: 's-not-run' };
const ask = (i: JiraIssue) => `Refer to Jira issue ${i.key} "${i.summary}" (details: http://127.0.0.1:3001/api/jira/issues/${i.key}): `;

/** Writes the issue into User stories under its Jira key. An update keeps AC numbers by position and the tester's own notes. */
async function importIssue(i: JiraIssue, existing: UserStory | null) {
  const p = parseStoryText([i.summary, i.description, i.acceptance && `Acceptance criteria:\n${i.acceptance}`].filter(Boolean).join('\n\n'));
  const fields: Record<string, unknown> = {
    title: i.summary, criteria: p.criteria.map((text, k) => ({ n: existing?.criteria[k]?.n, text })), source: `Jira ${i.key} · ${i.url}`,
  };
  if (p.story) fields.story = p.story;
  for (const k of ['in_scope', 'out_scope', 'notes'] as const) if (p[k]) fields[k] = p[k];
  // A story linked to the issue by its Jira key (e.g. SL-008 → PROJ-42) is updated under its own code.
  return api.saveUserStory(existing?.code ?? i.key, fields, existing ? `Updated from Jira ${i.key}` : `Imported from Jira ${i.key}`, !existing);
}

export function JiraSection({ onAsk }: { onAsk: (text: string) => void }) {
  const [cfg, setCfg] = useState<JiraSettings | null>(null);
  const [list, setList] = useState<JiraIssueList | null>(null);
  const [written, setWritten] = useState<Map<string, string>>(new Map()); // Jira key → story code (its own key or a linked story)
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<JiraIssue | null>(null);

  const loadStories = () => api.userStories().then((r) => {
    const w = r.stories.filter((s) => s.written);
    setWritten(new Map([...w.map((s) => [s.code, s.code] as const), ...w.filter((s) => s.jiraKey).map((s) => [s.jiraKey!, s.code] as const)]));
  }).catch(() => {});
  const load = async () => {
    setBusy(true); setErr(null);
    try {
      const c = await api.jiraSettings();
      setCfg(c);
      if (c.configured && c.boardId) { setList(await api.jiraIssues()); loadStories(); }
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  useEffect(() => { load(); }, []);

  const t = q.trim().toLowerCase();
  const match = (i: JiraIssue) => !t || `${i.key} ${i.summary} ${i.status} ${i.type} ${i.assignee} ${i.labels.join(' ')}`.toLowerCase().includes(t);
  const shown = useMemo(() => (list?.issues ?? []).filter(match), [list, t]);
  const groups = useMemo(() => list?.groups?.map((g) => ({ ...g, shown: g.issues.filter(match) })).filter((g) => !t || g.shown.length), [list, t]);
  const row = (i: JiraIssue) => (
    <div key={i.key} className="kn-row">
      <button className="kn-main" onClick={() => setOpen(i)} title={`${i.key} · ${i.type} · ${i.status}`}>
        <span className="jira-key mono">{i.key}</span>
        <span className="recent-name"><b>{i.summary}</b><span className="muted small">{i.type} · {i.status}{written.has(i.key) ? ` · in User stories${written.get(i.key) !== i.key ? ` as ${written.get(i.key)}` : ''}` : ''}</span></span>
      </button>
      <button className="icon ghost" title="Ask Claude about this issue" onClick={() => onAsk(ask(i))}><Icon name="chat" size={14} /></button>
    </div>
  );

  const title = `Jira board${list ? ` (${list.issues.length})` : ''}`;
  return (
    <Section id="jira" title={title}
      right={<button className="icon ghost" title="Reload from Jira" disabled={busy} onClick={load}><Icon name="refresh" size={14} /></button>}>
      {!cfg && busy && <p className="muted small">Loading…</p>}
      {cfg && !cfg.configured && <p className="muted small">Not connected. Add your Jira site and token in <b>Settings → Jira connection</b>, then press reload.</p>}
      {cfg?.configured && !cfg.boardId && <p className="muted small">Connected, but no board chosen. Pick one in <b>Settings → Jira connection</b>.</p>}
      {list && (
        <>
          <p className="muted small">{list.boardName || `Board #${list.boardId}`}{list.jql ? <> · <span className="mono">{list.jql}</span></> : ''}{list.truncated ? ` · first ${list.issues.length} of ${list.total}` : ''}</p>
          {list.issues.length > 6 && <input className="jira-q" placeholder="Filter issues…" value={q} onChange={(e) => setQ(e.target.value)} />}
        </>
      )}
      {err && <p className="small fail-text wrap">{err}</p>}
      {busy && list && <p className="muted small"><span className="spinner" /> Reloading…</p>}
      <div className="jira-list">
        {groups ? groups.map((g) => <SprintGroup key={g.id} group={g} count={g.shown.length} forceOpen={!!t}>{g.shown.map(row)}</SprintGroup>) : shown.map(row)}
      </div>
      {list && !list.issues.length && <p className="muted small">No issues on this board{list.jql ? ' for this filter' : ''}.</p>}
      {list && list.issues.length > 0 && !shown.length && <p className="muted small">No issue matches “{q}”.</p>}
      {open && <IssueDrawer issue={open} code={written.get(open.key) ?? open.key} onClose={() => setOpen(null)} onImported={loadStories} onAsk={() => { onAsk(ask(open)); setOpen(null); }} />}
    </Section>
  );
}

const day = (iso: string) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '');
const STATE_LABEL: Record<string, string> = { active: 'Active', future: 'Planned', closed: 'Closed' };

/** One sprint (or the backlog) of a scrum board, folded like Jira's backlog view. Closed sprints start folded. */
function SprintGroup({ group: g, count, forceOpen, children }: { group: JiraSprintGroup; count: number; forceOpen: boolean; children: ReactNode }) {
  const [open, setOpen] = usePersisted(`ai.jira.sprint.${g.id}`, g.state !== 'closed');
  const shown = open || forceOpen;
  const dates = g.startDate && `${day(g.startDate)} – ${day(g.endDate)}`;
  return (
    <div className={`jira-group g-${g.state}`}>
      <button className="jira-group-head" onClick={() => setOpen(!open)} title={g.goal ? `Sprint goal: ${g.goal}` : g.name}>
        <span className={`turn${shown ? ' on' : ''}`}><Icon name="chevRight" size={12} className="chev" /></span>
        <b>{g.name}</b>
        {STATE_LABEL[g.state] && <span className={`jira-state s-${g.state}`}>{STATE_LABEL[g.state]}</span>}
        <span className="muted small">{[dates, `${count} issue${count === 1 ? '' : 's'}${g.truncated ? ` (first of ${g.total})` : ''}`].filter(Boolean).join(' · ')}</span>
      </button>
      <Collapse open={shown}>
        <div className="jira-group-body">
          {g.goal && <p className="muted small jira-goal">{g.goal}</p>}
          {children}
          {!count && <p className="muted small">{g.state === 'backlog' ? 'Backlog is empty.' : 'No issues in this sprint.'}</p>}
        </div>
      </Collapse>
    </div>
  );
}

function IssueDrawer({ issue: i, code, onClose, onImported, onAsk }: { issue: JiraIssue; code: string; onClose: () => void; onImported: () => void; onAsk: () => void }) {
  const [story, setStory] = useState<UserStory | null | undefined>(undefined); // undefined = loading, null = not written yet
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api.userStory(code).then((s) => setStory(s.written ? s : null)).catch(() => setStory(null));
  useEffect(() => { load(); }, [code]);

  const doImport = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await importIssue(i, story ?? null);
      setMsg({ ok: true, text: r.changed.length ? `${story ? 'Updated' : 'Imported'} ${r.code} in User stories (${r.changed.join(', ')}).` : 'Already up to date. Nothing changed.' });
      await load(); onImported();
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };

  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer wide kn-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h3><span className="mono">{i.key}</span> {i.summary}</h3><button className="icon" onClick={onClose}>✕</button></div>
        <p className="small">
          <span className={`badge ${STATUS_CLASS[i.statusCategory] ?? 's-not-run'}`}>{i.status}</span>{' '}
          <span className="muted">{[i.type, i.priority, i.assignee || 'Unassigned', i.updated && `updated ${new Date(i.updated).toLocaleString()}`].filter(Boolean).join(' · ')}</span>
        </p>
        {i.labels.length > 0 && <p className="muted small">Labels: {i.labels.join(', ')}</p>}
        <div className="kn-actions">
          <button className="btn primary" disabled={busy || story === undefined} onClick={doImport}>{busy ? 'Saving…' : story ? 'Update user story from Jira' : 'Import into User stories'}</button>
          <button className="btn" onClick={onAsk}>Ask Claude about it</button>
          <a className="btn" href={i.url} target="_blank" rel="noreferrer">Open in Jira</a>
        </div>
        {story && <p className="muted small">Already in User stories as {story.code} ({story.criteria.length} AC, {story.cases.length} linked case(s)). Updating keeps your AC numbers and notes; every change goes to the story history.</p>}
        {msg && <p className="small" style={{ color: msg.ok ? 'var(--pass)' : 'var(--fail)' }}>{msg.text}</p>}
        <div className="field-label">Description</div>
        <div className="pre">{i.description || '—'}</div>
        {i.acceptance && <><div className="field-label" style={{ marginTop: 10 }}>Acceptance criteria</div><div className="pre">{i.acceptance}</div></>}
      </aside>
    </div>
  );
}
