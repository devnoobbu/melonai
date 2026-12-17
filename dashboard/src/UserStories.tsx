import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, Sprint, SprintEntry, StoryCaseRef, UserStory, UserStoryInput, UserStorySummary } from './api';
import { parseStoryText } from './storyParse';
import { usePersisted } from './usePersisted';
import { statusLabel } from './status';
import { confirmDialog, promptDialog } from './Dialog';

const JIRA_PROJECT_KEY = String(import.meta.env.VITE_JIRA_PROJECT_KEY ?? '').trim().replace(/[^A-Za-z0-9_]/g, '');

const fmtTime = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : '—');
const rows = (s: string, min = 2) => Math.min(14, Math.max(min, s.split('\n').length + 1));
const STATUS_CLS: Record<string, string> = { Draft: '', Confirmed: ' s-passed', Changed: ' s-blocked', Dropped: ' s-failed' };
const RESULT_CLS: Record<string, string> = { passed: ' s-passed', failed: ' s-failed', blocked: ' s-blocked', notRun: '' };

function StatusBadge({ s }: { s: UserStorySummary | UserStory }) {
  if (!s.written) return <span className="badge muted">Not written</span>;
  return <span className={'badge' + (STATUS_CLS[s.status ?? ''] ?? '')}>{s.status}</span>;
}

function Coverage({ s }: { s: UserStorySummary }) {
  if (!s.acTotal) return <span className="muted">—</span>;
  const cls = s.acCovered === s.acTotal ? ' s-passed' : s.acCovered ? ' s-blocked' : ' s-failed';
  return <span className={'badge' + cls} title="Acceptance criteria that have at least one linked test case">{s.acCovered}/{s.acTotal}</span>;
}

const trailTitle = (t: SprintEntry[]) => t.map((e) => `${e.sprint}${e.carried ? ` (carried over${e.from ? ` from ${e.from}` : ''})` : ''} · ${e.by === 'board' ? 'from the Jira board' : 'set by hand'} ${fmtTime(e.at)}`).join('\n');

/** The sprint trail: Sprint 1 → Sprint 2 ↻ (↻ = carried over into that sprint). compact = only the current sprint. */
function SprintTrail({ t, compact }: { t?: SprintEntry[]; compact?: boolean }) {
  if (!t?.length) return <span className="muted">—</span>;
  const shown = compact ? t.slice(-1) : t;
  const carried = t.some((e) => e.carried);
  return (
    <span className="us-sprints" title={trailTitle(t)}>
      {shown.map((e, i) => (
        <span key={e.sprint}>{i > 0 && <span className="muted"> → </span>}
          <span className={'badge us-sprint' + (e.carried ? ' carried' : '')}>{e.sprint}{e.carried ? ' ↻' : ''}</span></span>
      ))}
      {compact && carried && t.length > 1 && <span className="small muted"> from {t[0].sprint}</span>}
    </span>
  );
}

const SprintTag = ({ s }: { s: string | null }) => (s ? <span className="badge us-sprint">{s}</span> : null);

/** The story's Jira issue, linked to the Jira site from Settings → Jira connection when there is one. */
function JiraKey({ k, site }: { k?: string; site: string }) {
  if (!k) return <span className="muted">—</span>;
  if (!site) return <span className="mono">{k}</span>;
  return <a className="mono" href={`${site.replace(/\/+$/, '')}/browse/${k}`} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} title={`Open ${k} in Jira`}>{k}</a>;
}

function CaseChip({ c, onOpen }: { c: StoryCaseRef; onOpen: (id: string) => void }) {
  return (
    <button className={'badge us-chip' + RESULT_CLS[c.result]} onClick={() => onOpen(c.id)}
      title={`${c.name} · ${statusLabel(c.status ?? 'Not Run')}${c.stale ? ' · last edited before this criterion was reworded: check it still matches' : ''}`}>
      {c.id}{c.stale ? ' ⚠' : ''}
    </button>
  );
}

const EMPTY: UserStoryInput = { title: '', story: '', criteria: [], in_scope: '', out_scope: '', notes: '', source: '', status: 'Draft', jira_key: '', parent_code: '', brd_code: '', sprints: [] };

function Editor({ story, code: fixedCode, statuses, sprintNames, onSaved, onCancel }: {
  story: UserStory | null; code?: string; statuses: string[]; sprintNames: string[]; onSaved: (code: string) => void; onCancel: () => void;
}) {
  const start = story ? {
    title: story.title, story: story.story, criteria: story.criteria.map((a) => ({ n: a.n, text: a.text })), in_scope: story.in_scope, out_scope: story.out_scope,
    notes: story.notes, source: story.source, status: story.written ? story.status : 'Draft', jira_key: story.jira_key ?? '', parent_code: story.parentCode ?? '', brd_code: story.brd_code ?? '', sprints: (story.sprints ?? []).map((e) => ({ sprint: e.sprint, carried: e.carried })),
  } : EMPTY;
  const [f, setF] = useState<UserStoryInput>(start);
  const [code, setCode] = useState(fixedCode ?? '');
  const [reason, setReason] = useState('');
  const [paste, setPaste] = useState('');
  const [filled, setFilled] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const isNew = !story?.written;
  // A code that is a ticket of the Jira project (VITE_JIRA_PROJECT_KEY in .env, e.g. PROJ -> PROJ-42) is its own Jira key.
  const isTicket = !!JIRA_PROJECT_KEY && new RegExp(`^${JIRA_PROJECT_KEY}-\\d+$`, 'i').test(code.trim());

  const fill = async () => {
    const p = parseStoryText(paste);
    const next = { ...f };
    const got: string[] = [];
    if (p.title) { next.title = p.title; got.push('title'); }
    if (p.story) { next.story = p.story; got.push('story'); }
    if (p.criteria.length) {
      const current = f.criteria.filter((a) => a.text.trim());
      if (!current.length || await confirmDialog({ title: `Replace the ${current.length} current acceptance criteria?`, message: `They are replaced with the ${p.criteria.length} pasted ones. A criterion with exactly the same text keeps its AC number.`, confirmLabel: 'Replace' })) {
        next.criteria = p.criteria.map((text) => ({ n: current.find((a) => a.text.trim() === text)?.n, text }));
        got.push(`${p.criteria.length} acceptance criteria`);
      }
    }
    if (p.in_scope) { next.in_scope = p.in_scope; got.push('in scope'); }
    if (p.out_scope) { next.out_scope = p.out_scope; got.push('out of scope'); }
    if (p.notes) { next.notes = p.notes; got.push('notes'); }
    if (!fixedCode && !code && p.code) { setCode(p.code); got.unshift(`code ${p.code}`); }
    setF(next);
    setFilled(got.length ? `Filled ${got.join(', ')}. Check them before you save.` : 'Nothing recognised. Headings like "Acceptance criteria:" or "Out of scope:" help.');
  };

  const setAc = (i: number, text: string) => setF({ ...f, criteria: f.criteria.map((a, j) => (j === i ? { ...a, text } : a)) });
  const setSprint = (i: number, patch: Partial<UserStoryInput['sprints'][number]>) => setF({ ...f, sprints: f.sprints.map((e, j) => (j === i ? { ...e, ...patch } : e)) });
  const nextSprint = sprintNames.find((n) => !f.sprints.some((e) => e.sprint === n)) ?? '';
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      // A story keyed by its Jira ticket is linked to that ticket.
      const r = await api.saveUserStory(code.trim(), isTicket ? { ...f, jira_key: code.trim() } : f, reason, !fixedCode);
      onSaved(r.code);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="case-editor">
      <details className="us-paste" open={isNew && !f.story && !f.criteria.length}>
        <summary>📋 Paste to fill</summary>
        <p className="muted small">Paste the story from Jira, an email or the BRD. Headings such as <i>Acceptance criteria</i>, <i>In scope</i>, <i>Out of scope</i> and <i>Notes</i>, numbered or bulleted criteria and Given / When / Then blocks are recognised. This runs only in your browser.</p>
        <textarea rows={6} value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={'SL-007 - Approve a request\nAs an approver, I want …\n\nAcceptance criteria:\n1. …\n2. …\n\nOut of scope: …'} />
        <div className="bug-btns"><button className="btn" disabled={!paste.trim()} onClick={fill}>Fill the fields</button>{filled && <span className="small muted">{filled}</span>}</div>
      </details>

      <div className="us-row">
        <label className="field">
          <div className="field-label">Jira ticket *</div>
          <input value={code} disabled={!!fixedCode} onChange={(e) => setCode(e.target.value)} placeholder="e.g. PROJ-42" />
        </label>
        <label className="field" title="The code in the ticket's title, e.g. SL-004 for &quot;[SL-004] Final Transaction Approval&quot;. Several tickets can share a code; separate several codes with commas.">
          <div className="field-label">BRD code</div>
          <input value={f.brd_code} onChange={(e) => setF({ ...f, brd_code: e.target.value })} placeholder="e.g. SL-004" />
        </label>
        {!isTicket && (
          <label className="field" title="The Jira issue of this story when it is not keyed by its ticket. The sprint sync then follows this issue.">
            <div className="field-label">Jira key</div>
            <input value={f.jira_key} onChange={(e) => setF({ ...f, jira_key: e.target.value })} placeholder="e.g. PROJ-42" />
          </label>
        )}
        <label className="field" title="Only for a ticket that continues another story's AC numbers, e.g. PROJ-212 is part of PROJ-28. Leave empty for a story with its own criteria.">
          <div className="field-label">Part of story</div>
          <input value={f.parent_code} onChange={(e) => setF({ ...f, parent_code: e.target.value })} placeholder="e.g. PROJ-28" />
        </label>
        <label className="field">
          <div className="field-label">Status</div>
          <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>{statuses.map((s) => <option key={s}>{s}</option>)}</select>
        </label>
      </div>
      <label className="field"><div className="field-label">Title</div>
        <input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="e.g. Password Reset" /></label>
      <label className="field"><div className="field-label">Story</div>
        <textarea rows={rows(f.story, 3)} value={f.story} onChange={(e) => setF({ ...f, story: e.target.value })} placeholder="As a … I want … so that …" /></label>

      <div className="field">
        <div className="field-label">Acceptance criteria</div>
        {f.criteria.map((a, i) => (
          <div key={a.n ?? `new${i}`} className="us-ac-edit">
            <span className="mono us-ac-n">{a.n ? `AC${a.n}` : 'new'}</span>
            <textarea rows={rows(a.text, 1)} value={a.text} onChange={(e) => setAc(i, e.target.value)} placeholder="What must be true for the story to be done" />
            <button className="icon" title="Remove this criterion" onClick={() => setF({ ...f, criteria: f.criteria.filter((_, j) => j !== i) })}>✕</button>
          </div>
        ))}
        <button className="btn small-btn" onClick={() => setF({ ...f, criteria: [...f.criteria, { text: '' }] })}>＋ Add criterion</button>
        <p className="muted small">AC numbers never change, so a removed number is not reused.</p>
      </div>

      <div className="field">
        <div className="field-label">Sprints</div>
        {f.sprints.map((e, i) => (
          <div key={i} className="us-sprint-edit">
            <select value={e.sprint} onChange={(ev) => setSprint(i, { sprint: ev.target.value })}>
              {[...new Set([...sprintNames, e.sprint])].map((n) => <option key={n}>{n}</option>)}
            </select>
            <label className="small" title="The story was not finished in the sprint before and moved into this one">
              <input type="checkbox" checked={e.carried} disabled={i === 0} onChange={(ev) => setSprint(i, { carried: ev.target.checked })} /> carried over
            </label>
            <button className="icon" title="Remove this sprint" onClick={() => setF({ ...f, sprints: f.sprints.filter((_, j) => j !== i) })}>✕</button>
          </div>
        ))}
        <button className="btn small-btn" disabled={!nextSprint} onClick={() => setF({ ...f, sprints: [...f.sprints, { sprint: nextSprint, carried: f.sprints.length > 0 }] })}>＋ Add sprint</button>
        <p className="muted small">{sprintNames.length
          ? 'Oldest first. New sprints the story gets on the Jira board are added by themselves; what you set here stays as it is.'
          : 'No sprints yet: sync with the Jira board on the User stories page first.'}</p>
      </div>

      <label className="field"><div className="field-label">In scope</div>
        <textarea rows={rows(f.in_scope)} value={f.in_scope} onChange={(e) => setF({ ...f, in_scope: e.target.value })} /></label>
      <label className="field"><div className="field-label">Out of scope</div>
        <textarea rows={rows(f.out_scope)} value={f.out_scope} onChange={(e) => setF({ ...f, out_scope: e.target.value })} /></label>
      <label className="field"><div className="field-label">Notes / open questions</div>
        <textarea rows={rows(f.notes)} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} placeholder="e.g. Confirmed with the BA on Oct 10: max 3 signatories" /></label>
      <label className="field"><div className="field-label">Source</div>
        <input value={f.source} onChange={(e) => setF({ ...f, source: e.target.value })} placeholder="e.g. Jira PROJ-61, BRD v1.2 §4.3, email from the BA" /></label>
      <label className="field"><div className="field-label">Reason for the change (kept in the story history)</div>
        <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={isNew ? 'e.g. Written from the sprint 4 refinement' : 'e.g. AC2 reworded after BA feedback'} /></label>
      {err && <div className="error-bar">{err}</div>}
      <div className="editor-btns">
        <button className="btn primary" disabled={busy || !code.trim()} onClick={save}>{busy ? 'Saving…' : isNew ? 'Save story' : 'Save changes'}</button>
        <button className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

function Block({ label, text }: { label: string; text: string }) {
  if (!text.trim()) return null;
  return <div className="field"><div className="field-label">{label}</div><p className="us-text">{text}</p></div>;
}

function History({ items }: { items: UserStory['history'] }) {
  if (!items.length) return <p className="muted small">No changes yet.</p>;
  return (
    <ul className="us-hist">
      {items.map((h, i) => (
        <li key={i}>
          <span className="muted small">{fmtTime(h.at)}</span>{' '}<SprintTag s={h.sprint} />{' '}
          {h.field === 'created' ? <strong>Story created</strong> : h.field === 'deleted' ? <strong title={h.old_value ?? ''}>Story deleted</strong> : (
            <><strong>{h.field}</strong>{' '}{h.old_value === null ? 'added' : h.new_value === null ? 'removed' : 'changed'}
              {h.old_value !== null && <span className="us-old">{h.old_value}</span>}
              {h.new_value !== null && <span className="us-new">{h.new_value}</span>}</>
          )}
          {h.reason && <span className="muted small"> · {h.reason}</span>}
        </li>
      ))}
    </ul>
  );
}

function StoryDrawer({ code, statuses, sprintNames, jiraSite, refreshKey, onOpenCase, onChanged, onClose }: {
  code: string | null; refreshKey: string; statuses: string[]; sprintNames: string[]; jiraSite: string; onOpenCase: (id: string) => void; onChanged: () => void; onClose: () => void;
}) {
  const [s, setS] = useState<UserStory | null>(null);
  const [current, setCurrent] = useState(code);
  const [editing, setEditing] = useState(code === null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback((c: string) => api.userStory(c).then((x) => { setS(x); setErr(null); }).catch((e) => setErr((e as Error).message)), []);
  useEffect(() => { if (current && !editing) load(current); }, [current, load, refreshKey]);
  const remove = async () => {
    if (!current) return;
    const reason = await promptDialog({
      title: `Delete the written story ${current}?`,
      message: 'Its story, acceptance criteria, scope and notes are removed. Test cases keep their Requirement IDs. The deleted text stays in the story history.',
      input: { label: 'Reason (optional, kept in the story history)' },
      confirmLabel: 'Delete story', danger: true,
    });
    if (reason === null) return;
    try { await api.deleteUserStory(current, reason); onChanged(); onClose(); } catch (e) { setErr((e as Error).message); }
  };

  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer us-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <h3>{current ? <><span className="mono">{s?.code ?? current}</span>{s?.title ? ` · ${s.title}` : ''}</> : 'New user story'}</h3>
          <span className="td-tools">
            {s && !editing && <button className="btn small-btn" onClick={() => setEditing(true)}>{s.written ? '✏️ Edit' : '✏️ Write this story'}</button>}
            {s?.written && !editing && <button className="btn small-btn" title="Delete this written story" onClick={remove}>🗑 Delete</button>}
            <button className="icon" onClick={onClose}>✕</button>
          </span>
        </div>
        {err && <div className="error-bar">{err}</div>}

        {editing ? (
          (current === null || s) && (
            <Editor story={s} code={current ?? undefined} statuses={statuses} sprintNames={sprintNames}
              onCancel={() => (current ? setEditing(false) : onClose())}
              onSaved={(c) => { setEditing(false); setCurrent(c); load(c); onChanged(); }} />
          )
        ) : s && (
          <>
            <p className="small"><StatusBadge s={s} />{' '}
              {s.jira_key && <><span className="muted">Jira</span> <JiraKey k={s.jira_key} site={jiraSite} />{' · '}</>}
              {s.brd_code && <><span className="muted">BRD code</span> <span className="mono">{s.brd_code}</span>{' · '}</>}
              {s.aliases && <><span className="muted" title="Test cases can still use these codes in their Requirement IDs">Older code</span> <span className="mono">{s.aliases}</span>{' · '}</>}
              <span className="muted">{s.written ? `Last edited ${fmtTime(s.updatedAt)}` : 'Test cases use this code, but the story has not been written here yet.'}</span>
            </p>
            {(s.parentCode || !!s.tickets?.length) && (
              <p className="small muted">
                {s.parentCode && <>Continues the AC numbers of <button className="us-link mono" onClick={() => setCurrent(s.parentCode!)}>{s.parentCode}</button>{s.tickets?.length ? ' · ' : ''}</>}
                {!!s.tickets?.length && <>{s.parentCode ? 'Other tickets' : 'Tickets continuing these AC numbers'}: {s.tickets.map((t, i) => (
                  <span key={t.code}>{i > 0 && ', '}<button className="us-link mono" title={t.title} onClick={() => setCurrent(t.code)}>{t.jiraKey || t.code}</button></span>
                ))}</>}
              </p>
            )}
            {s.written && <div className="field"><div className="field-label">Sprints</div><SprintTrail t={s.sprints} /></div>}
            <Block label="Story" text={s.story} />

            {s.criteria.length > 0 && (
              <div className="field">
                <div className="field-label">Acceptance criteria</div>
                {s.criteria.map((a) => (
                  <div key={a.n} className={'us-ac' + (a.cases.length ? '' : ' gap')}>
                    <span className="mono us-ac-n">AC{a.n}</span>
                    <div className="us-ac-body">
                      <p className="us-text">{a.text}</p>
                      {(a.addedSprint || a.changedSprint) && (
                        <p className="small muted us-ac-sprint">
                          {a.addedSprint && <>Added in {a.addedSprint}</>}
                          {a.addedSprint && a.changedSprint && ' · '}
                          {a.changedSprint && <>{a.addedSprint ? 'reworded' : 'Reworded'} in {a.changedSprint}</>}
                        </p>
                      )}
                      <div className="us-chips">
                        {a.cases.length ? a.cases.map((c) => <CaseChip key={c.id} c={c} onOpen={onOpenCase} />) : <span className="small us-none">No test case yet</span>}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
            <Block label="In scope" text={s.in_scope} />
            <Block label="Out of scope" text={s.out_scope} />
            <Block label="Notes / open questions" text={s.notes} />
            <Block label="Source" text={s.source} />

            <div className="field">
              <div className="field-label">Linked test cases ({s.cases.length})</div>
              {s.cases.length ? (
                <table className="us-cases">
                  <tbody>
                    {s.cases.map((c) => (
                      <tr key={c.id} className="click" onClick={() => onOpenCase(c.id)}>
                        <td className="mono">{c.id}</td>
                        <td>{c.name}</td>
                        <td className="small">
                          {c.acs.length ? c.acs.map((n) => `AC${n}`).join(', ') : <span className="muted">whole story</span>}
                          {c.unknownAcs.length > 0 && <span className="us-none" title="These criteria do not exist in this story"> · {c.unknownAcs.map((n) => `AC${n}`).join(', ')}?</span>}
                        </td>
                        <td><span className={'badge' + RESULT_CLS[c.result]}>{statusLabel(c.status ?? 'Not Run')}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : <p className="muted small">No test case has <span className="mono">{s.parentCode ? `${s.code}/AC…` : s.code}</span> in its Requirement IDs yet.</p>}
              {s.parentCode
                ? <p className="muted small">To link a case to these criteria, put <span className="mono">{s.code}/AC{s.criteria[0]?.n ?? 1}</span> in its Requirement IDs (the AC numbers continue {s.parentCode}'s).</p>
                : <p className="muted small">To link a case to criteria, put <span className="mono">{s.code}/AC1, AC3</span> in its Requirement IDs. <span className="mono">{s.code}</span> alone links it to the whole story.</p>}
            </div>

            <div className="field">
              <div className="field-label">Story history</div>
              <History items={s.history} />
            </div>
          </>
        )}
      </aside>
    </div>
  );
}

/** The tester's own user stories (instead of Jira): story, acceptance criteria and scope, linked to the test cases. */
export default function UserStoriesPage({ refreshKey, onOpenCase }: { refreshKey: string; onOpenCase: (id: string) => void }) {
  const [stories, setStories] = useState<UserStorySummary[]>([]);
  const [statuses, setStatuses] = useState<string[]>([]);
  const [sprints, setSprints] = useState<Sprint[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = usePersisted('stories.q', '');
  const [sprint, setSprint] = usePersisted('stories.sprint', ''); // '' = all, '-' = no sprint, 'carried' = carried over, else a sprint name
  const [sync, setSync] = useState<{ busy: boolean; text: string; error?: boolean }>({ busy: false, text: '' });
  const [open, setOpen] = useState<string | null | undefined>(undefined); // undefined = closed, null = new story
  const [jiraSite, setJiraSite] = useState('');
  useEffect(() => { api.jiraSettings().then((c) => setJiraSite(c.configured ? c.url : '')).catch(() => {}); }, []);

  const load = useCallback(() => api.userStories().then((r) => {
    setStories(r.stories.map((s) => ({ ...s, sprints: s.sprints ?? [] }))); setStatuses(r.statuses); setSprints(r.sprints ?? []); setErr(null);
  })
    .catch((e) => setErr((e as Error).message)), []);
  useEffect(() => { load(); }, [load, refreshKey]);

  // Follow the Jira board: on opening the page (the server waits 15 minutes between syncs) or on the button.
  const syncBoard = useCallback((force: boolean) => {
    setSync({ busy: true, text: 'Checking the Jira board…' });
    api.syncSprints(force).then((r) => {
      setSync({ busy: false, text: `Sprints from ${r.board || 'the Jira board'}, checked ${fmtTime(r.syncedAt)}${r.changed.length ? ` · moved: ${r.changed.join(', ')}` : ''}` });
      load();
    }).catch((e) => setSync({ busy: false, text: `Jira board not checked: ${(e as Error).message}`, error: true }));
  }, [load]);
  useEffect(() => { syncBoard(false); }, [syncBoard]);

  const needle = q.trim().toLowerCase();
  const shown = useMemo(() => stories.filter((s) => (!needle || `${s.code} ${s.brdCode ?? ''} ${s.aliases ?? ''} ${s.parentCode ?? ''} ${s.title} ${s.modules.join(' ')} ${s.status ?? ''}`.toLowerCase().includes(needle))
    && (!sprint || (sprint === '-' ? s.written && !s.sprints.length : sprint === 'carried' ? s.sprints.some((e) => e.carried) : s.sprints.some((e) => e.sprint === sprint)))), [stories, needle, sprint]);
  const missing = stories.filter((s) => !s.written).length;
  const sprintNames = sprints.map((s) => s.name);

  return (
    <>
      <p className="note small">
        Write down the user stories you test against: the story, its acceptance criteria and what is in or out of scope.
        Each Jira ticket has its own story. Test cases link to it through their Requirement IDs (<span className="mono">PROJ-40</span> or <span className="mono">PROJ-40/AC3</span>); older codes such as <span className="mono">SL-007/AC3</span> still work.
        The Melon Chat does not read these on every message. Ask it when you need it, e.g. <i>"check PROJ-40 against its test cases"</i> or <i>"write test cases for PROJ-173"</i>.
      </p>
      <div className="filters">
        <input placeholder="Search user stories…" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={sprint} onChange={(e) => setSprint(e.target.value)} title="Stories that were in this sprint">
          <option value="">All sprints</option>
          {sprints.map((s) => <option key={s.name} value={s.name}>{s.name}{s.state === 'active' ? ' (active)' : ''}</option>)}
          <option value="carried">Carried over</option>
          <option value="-">No sprint</option>
        </select>
        {missing > 0 && <span className="small muted">{missing} code{missing > 1 ? 's' : ''} used by test cases without a written story</span>}
        <button className="btn" disabled={sync.busy} onClick={() => syncBoard(true)} title="Read the sprints from the Jira board now">⟳ Sync sprints</button>
        <button className="btn primary" onClick={() => setOpen(null)}>＋ New story</button>
      </div>
      {sync.text && <p className={'small ' + (sync.error ? 'us-none' : 'muted')}>{sync.text}</p>}
      {err && <div className="error-bar">{err}</div>}

      {shown.length ? (
        <div className="table-wrap">
          <table>
            <thead><tr><th title="The story's Jira ticket">Jira ticket</th><th title="The code in the ticket's title. Several tickets can share one.">BRD code</th><th>Title</th><th>Status</th><th title="Current sprint; ↻ = carried over into it">Sprint</th><th>Module</th><th>Cases</th><th>Passed</th><th>Failed</th><th>Blocked</th><th>Not executed</th><th title="Acceptance criteria with at least one linked test case">AC covered</th></tr></thead>
            <tbody>
              {shown.map((s) => (
                <tr key={s.code} className="click" onClick={() => setOpen(s.code)}>
                  <td title={s.parentCode ? `Continues the AC numbers of ${s.parentCode}` : undefined}>{s.jiraKey ? <JiraKey k={s.jiraKey} site={jiraSite} /> : <span className="mono">{s.code}</span>}</td>
                  <td className="mono">{s.brdCode || <span className="muted">—</span>}</td>
                  <td>{s.title ||<span className="muted">—</span>}</td>
                  <td><StatusBadge s={s} /></td>
                  <td><SprintTrail t={s.sprints} compact /></td>
                  <td>{s.modules.join(', ') || <span className="muted">—</span>}</td>
                  <td>{s.total}</td><td>{s.passed}</td><td>{s.failed}</td><td>{s.blocked}</td><td>{s.notRun}</td>
                  <td><Coverage s={s} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="empty">{needle ? 'Nothing matches your search.' : 'No user stories yet. Click ＋ New story to write one.'}</p>}

      {open !== undefined && (
        <StoryDrawer code={open} statuses={statuses} sprintNames={sprintNames} jiraSite={jiraSite} refreshKey={refreshKey} onOpenCase={onOpenCase} onChanged={load} onClose={() => setOpen(undefined)} />
      )}
    </>
  );
}
