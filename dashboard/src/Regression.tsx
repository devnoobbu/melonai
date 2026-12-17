import { useCallback, useEffect, useMemo, useState } from 'react';
import { usePersisted } from './usePersisted';
import { api, RegressionOverview, RegressionCase, RegressionTimelineItem } from './api';
import RegressionRunPanel, { regBadge, fmtTime, fmtDur } from './RegressionReport';
import SearchToggle from './SearchToggle';
import ShotLink from './ShotLink';
import { statusLabel } from './status';
import { confirmDialog } from './Dialog';

// Regression tab: its own runs (Regression #1, #2...), statuses and issues. Nothing here changes the SIT statuses, the
// Bugs / Blocked tabs or the Test Report; a finding reaches SIT only through "Promote to SIT".

type View = 'runs' | 'cases' | 'issues';

export default function RegressionPage({ activeRunId, headed, onStarted, onChanged, onSummary }: {
  activeRunId: number | null; headed: boolean; onStarted: (runId: number) => void; onChanged: () => void;
  onSummary: (d: RegressionOverview | null) => void; // lets the page header cards show regression numbers on this tab
}) {
  const [data, setData] = useState<RegressionOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = usePersisted<View>('reg.view', 'runs');
  const [openRun, setOpenRun] = usePersisted<number | null>('reg.openRun', null);
  const [openCase, setOpenCase] = useState<string | null>(null);

  const load = useCallback(() => api.regression().then((d) => { setData(d); setError(null); }).catch((e) => setError((e as Error).message)), []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const t = setInterval(load, activeRunId ? 2000 : 15000);
    return () => clearInterval(t);
  }, [load, activeRunId]);

  const busy = activeRunId !== null;
  const start = async (opts: { scope?: 'suite' | 'all'; ids?: string[] }) => {
    try {
      const { runId } = await api.startRegression({ ...opts, headed });
      setView('runs'); setOpenRun(runId); setOpenCase(null);
      onStarted(runId);
      load();
    } catch (e) { setError((e as Error).message); }
  };
  const rerun = async (id: number) => {
    try { await api.rerunRun(id); setOpenRun(id); onChanged(); load(); } catch (e) { setError((e as Error).message); }
  };
  const changed = () => { load(); onChanged(); };

  useEffect(() => { onSummary(data); }, [data, onSummary]);
  useEffect(() => () => onSummary(null), [onSummary]);

  if (!data) return error ? <div className="error-bar">{error}</div> : <p className="muted">Loading…</p>;
  const openIssues = data.issues.filter((i) => i.status === 'Open').length;
  const isActiveReg = data.runs.some((r) => r.id === activeRunId);

  return (
    <div className="regression">
      <div className="reg-bar">
        <div>
          <b>Regression suite</b> <span className="muted">· group “{data.group.name}”: {data.suite.members} case(s), {data.suite.runnable} automated &amp; unlocked</span>
          {!data.suite.members && <div className="muted small">Add cases to the “{data.group.name}” group (Test cases → 🏷 Groups) to build the suite.</div>}
        </div>
        <div className="actions">
          <button className="btn primary" disabled={busy || !data.suite.runnable} onClick={() => start({ scope: 'suite' })}
            title="Run the automated cases of the Regression group as a new regression run">
            {busy && isActiveReg ? 'Running…' : `▶ Run regression suite (${data.suite.runnable})`}
          </button>
          <button className="btn" disabled={busy} onClick={() => start({ scope: 'all' })} title="Run every automated case as a regression run">▶ All automated as regression</button>
        </div>
      </div>
      {error && <div className="error-bar">{error}</div>}
      {busy && !isActiveReg && <p className="note small">SIT run #{activeRunId} is in progress; a regression run can start when it ends.</p>}

      <div className="td-chips reg-views">
        {(['runs', 'cases', 'issues'] as View[]).map((v) => (
          <button key={v} className={'chip' + (view === v ? ' on' : '')} onClick={() => setView(v)}>
            {v === 'runs' ? `Runs (${data.runs.length})` : v === 'cases' ? `Cases (${data.cases.length})` : `Issues (${openIssues} open)`}
          </button>
        ))}
      </div>

      {view === 'runs' && (
        <div className="split">
          <div className="table-wrap">
            <table>
              <thead><tr><th>Regression</th><th>Started</th><th>Scope</th><th>Status</th><th>Pass</th><th>Fail</th><th>Blocked</th><th>Duration</th><th>Rerun</th></tr></thead>
              <tbody>
                {data.runs.map((r) => (
                  <tr key={r.id} className={'click' + (openRun === r.id ? ' sel' : '')} onClick={() => setOpenRun(r.id)}>
                    <td className="mono">#{r.reg_no}</td>
                    <td className="small">{fmtTime(r.started_at)}</td>
                    <td>{r.scope}{r.headed ? ' · headed' : ''}</td>
                    <td>{regBadge(r.status)}{r.review_status && <span className="review-mark" title={`Auto-review ${r.review_status}`}>✦</span>}</td>
                    <td>{r.passed}</td><td>{r.failed + r.not_run}</td><td>{r.blocked}</td>
                    <td className="small">{r.finished_at ? fmtDur(new Date(r.finished_at).getTime() - new Date(r.started_at).getTime()) : 'running…'}</td>
                    <td>
                      {r.failed + r.blocked + r.not_run > 0 && r.status !== 'running' && (
                        <button className="btn small-btn" disabled={busy} title="Run the failed and blocked cases again inside this same regression run"
                          onClick={(e) => { e.stopPropagation(); rerun(r.id); }} aria-label="Rerun failed and blocked">↻</button>
                      )}
                    </td>
                  </tr>
                ))}
                {!data.runs.length && <tr><td colSpan={9} className="empty">No regression runs yet. Click “Run regression suite”.</td></tr>}
              </tbody>
            </table>
          </div>
          {openRun && data.runs.some((r) => r.id === openRun) && (
            <RegressionRunPanel runId={openRun} live={activeRunId === openRun} busy={busy} onRerun={() => rerun(openRun)} onOpenCase={setOpenCase} onChanged={changed} onClose={() => setOpenRun(null)} />
          )}
        </div>
      )}

      {view === 'cases' && <CaseList cases={data.cases} onOpen={setOpenCase} />}
      {view === 'issues' && <IssueList data={data} onOpen={setOpenCase} />}

      {openCase && (
        <RegressionCaseDrawer tc={data.cases.find((c) => c.id === openCase) ?? null} id={openCase} busy={busy}
          onRun={() => start({ ids: [openCase] })} onChanged={changed} onClose={() => setOpenCase(null)} />
      )}
    </div>
  );
}

const caseStatus = (c: RegressionCase) => c.status ?? (c.automated ? 'Not Run Yet' : 'Not Automated');

function CaseList({ cases, onOpen }: { cases: RegressionCase[]; onOpen: (id: string) => void }) {
  const [q, setQ] = usePersisted('reg.cases.q', '');
  const [statusF, setStatusF] = usePersisted('reg.cases.status', '');
  const [suiteF, setSuiteF] = usePersisted('reg.cases.suite', '');
  const statuses = useMemo(() => [...new Set(cases.map((c) => statusLabel(caseStatus(c))))].sort(), [cases]);
  const needle = q.trim().toLowerCase();
  const shown = cases.filter((c) => (!statusF || statusLabel(caseStatus(c)) === statusF) && (!suiteF || (suiteF === 'in') === c.in_suite)
    && (!needle || `${c.id} ${c.name} ${c.module}`.toLowerCase().includes(needle)));
  return (
    <>
      <div className="filters">
        <SearchToggle placeholder="Search ID, name or module…" value={q} onChange={setQ} />
        <select value={statusF} onChange={(e) => setStatusF(e.target.value)}><option value="">All results</option>{statuses.map((s) => <option key={s}>{s}</option>)}</select>
        <select value={suiteF} onChange={(e) => setSuiteF(e.target.value)}><option value="">In suite or run before</option><option value="in">In the suite</option><option value="out">Not in the suite</option></select>
        <span className="muted">{shown.length} of {cases.length}</span>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>ID</th><th>Module</th><th>Test case</th><th>Regression result</th><th>Regression</th><th>Issues</th></tr></thead>
          <tbody>
            {shown.map((c) => (
              <tr key={c.id} className={'click' + (c.locked ? ' locked' : '')} onClick={() => onOpen(c.id)}>
                <td className="mono">{c.id}</td>
                <td><div>{c.module}</div><div className="muted small">{c.feature}</div></td>
                <td>{c.name}{!c.in_suite && <span className="group-tag reg-out">not in suite</span>}{c.locked && ' 🔒'}</td>
                <td>{regBadge(caseStatus(c))}{c.overridden && <span className="muted small"> · corrected</span>}</td>
                <td className="small">{c.reg_no ? <>#{c.reg_no}<br /><span className="muted">{fmtTime(c.run_at)}</span></> : '—'}</td>
                <td>{c.open_issues.map((k) => <span key={k} className="badge s-open">{k}</span>)}{c.jira_key && <span className="mono small"> {c.jira_key}</span>}</td>
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={6} className="empty">No cases match.</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}

function IssueList({ data, onOpen }: { data: RegressionOverview; onOpen: (id: string) => void }) {
  const [status, setStatus] = usePersisted('reg.issues.status', 'Open');
  const [kind, setKind] = usePersisted('reg.issues.kind', '');
  const shown = data.issues.filter((i) => (!status || i.status === status) && (!kind || i.kind === kind));
  const count = (k: string, s: string) => data.issues.filter((i) => i.kind === k && i.status === s).length;
  return (
    <>
      <div className="filters">
        <select value={status} onChange={(e) => setStatus(e.target.value)}><option value="">Any status</option><option>Open</option><option>Resolved</option><option>Reclassified</option></select>
        <select value={kind} onChange={(e) => setKind(e.target.value)}><option value="">Bugs and blocked</option><option>Bug</option><option>Blocked</option></select>
        <span className="muted">Bugs: {count('Bug', 'Open')} open · {count('Bug', 'Resolved')} resolved · Blocked: {count('Blocked', 'Open')} open · {count('Blocked', 'Resolved')} lifted</span>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Case</th><th>Kind</th><th>Status</th><th>Test case</th><th>First seen</th><th>Last seen</th><th>Runs</th><th>Reopened</th><th>Resolved</th><th>Latest reason / error</th></tr></thead>
          <tbody>
            {shown.map((i) => (
              <tr key={i.id} className="click" onClick={() => onOpen(i.test_case_id)}>
                <td className="mono">{i.test_case_id}</td>
                <td>{i.kind}{i.jira_key ? <span className="mono small"> {i.jira_key}</span> : ''}</td>
                <td>{regBadge(i.status)}</td>
                <td>{i.name}<div className="muted small">{i.module}</div></td>
                <td className="small">#{i.first_reg_no}<br />{fmtTime(i.first_seen_at)}</td>
                <td className="small">#{i.last_reg_no}<br />{fmtTime(i.last_seen_at)}</td>
                <td>{i.occurrences}</td>
                <td>{i.reopen_count || '—'}</td>
                <td className="small">{i.resolved_at ? <>#{i.resolved_reg_no}<br />{fmtTime(i.resolved_at)}</> : '—'}</td>
                <td className="small">{i.summary}</td>
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={10} className="empty">{data.issues.length ? 'Nothing matches.' : 'No regression issues yet.'}</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}

function describe(it: RegressionTimelineItem): [string, string] {
  const k = it.kind ?? 'Issue';
  const reg = it.regNo ? ` (Regression #${it.regNo})` : '';
  switch (it.type) {
    case 'run': return [`Regression #${it.regNo}: ${statusLabel(it.status ?? '')}`, it.status === 'Failed' ? 't-bad' : it.status === 'Passed' ? 't-good' : 't-warn'];
    case 'opened': return [`${k} opened${reg}`, 't-bad'];
    case 'reopened': return [`${k} reopened${reg} - it came back`, 't-bad'];
    case 'resolved': return [k === 'Bug' ? `Bug resolved${reg}` : `Blocker lifted${reg}`, 't-good'];
    case 'reclassified': return [`Bug reclassified as not-a-bug${reg}`, 't-warn'];
    case 'override': return [`Tester changed result ${statusLabel(it.from ?? '?')} → ${statusLabel(it.status ?? '')}${reg}`, 't-note'];
    case 'override_reset': return [`Tester reverted to the automation result${reg}`, 't-note'];
    case 'note': return ['Note', 't-note'];
    case 'jira_linked': return [it.from ? `Jira ticket changed ${it.from} → ${it.status}` : `Linked to Jira ticket ${it.status}`, 't-note'];
    case 'jira_unlinked': return [`Jira ticket ${it.from ?? ''} unlinked`, 't-note'];
    case 'promoted': return [`Promoted to SIT as ${it.status}${reg}`, 't-note'];
    default: return [it.type, ''];
  }
}

function RegressionCaseDrawer({ tc, id, busy, onRun, onChanged, onClose }: {
  tc: RegressionCase | null; id: string; busy: boolean; onRun: () => void; onChanged: () => void; onClose: () => void;
}) {
  const [items, setItems] = useState<RegressionTimelineItem[] | null>(null);
  const [note, setNote] = useState('');
  const [status, setStatus] = useState(tc?.status ?? 'Failed');
  const [comment, setComment] = useState(tc?.overridden ? tc.detail ?? '' : '');
  const [jira, setJira] = useState(tc?.jira_key ?? '');
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const loadTl = useCallback(() => api.regressionTimeline(id).then(setItems).catch(() => setItems([])), [id]);
  useEffect(() => { loadTl(); }, [loadTl, tc?.run_id, tc?.status, tc?.jira_key]);
  useEffect(() => { setStatus(tc?.status && ['Passed', 'Failed', 'Blocked'].includes(tc.status) ? tc.status : 'Failed'); setComment(tc?.overridden ? tc.detail ?? '' : ''); setJira(tc?.jira_key ?? ''); }, [tc?.run_id, tc?.status, tc?.overridden, tc?.jira_key]);

  const act = async (fn: () => Promise<unknown>, done: string) => {
    setErr(null); setMsg(null);
    try { await fn(); setMsg(done); onChanged(); await loadTl(); } catch (e) { setErr((e as Error).message); }
  };
  const ran = !!tc?.run_id;
  const finding = tc?.status === 'Failed' || tc?.status === 'Blocked';

  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <h3><span className="mono">{id}</span> {regBadge(tc ? caseStatus(tc) : 'Not Run Yet')} <span className="muted small">Regression</span></h3>
          <button className="icon" onClick={onClose}>✕</button>
        </div>
        <h2>{tc?.name ?? id}</h2>
        <p className="muted small">{tc?.module} › {tc?.feature} · Priority {tc?.priority}{tc && !tc.in_suite ? ' · not in the regression suite' : ''}</p>
        <p className="muted small">Regression results stay here: correcting, noting or linking them does not change the SIT status, Bugs / Blocked or the Test Report.</p>
        {tc?.automated && !tc.locked && <button className="btn primary" disabled={busy} onClick={onRun}>▶ Run in regression</button>}

        {ran && <>
          <h4>Latest: Regression #{tc!.reg_no} <span className="muted small">· {fmtTime(tc!.run_at)} · {fmtDur(tc!.duration_ms)}</span></h4>
          {tc!.detail && <pre className={tc!.status === 'Blocked' ? 'blocked-note' : tc!.status === 'Failed' ? 'err' : 'log'}>{tc!.overridden ? 'Tester comment: ' : ''}{tc!.detail}</pre>}
          {tc!.screenshot && <ShotLink file={tc!.screenshot} />}

          <div className="field">
            <div className="field-label">Correct the regression result{tc!.overridden ? ` (automation said ${tc!.auto_status})` : ''}</div>
            <select value={status} onChange={(e) => setStatus(e.target.value)}><option>Passed</option><option>Failed</option><option>Blocked</option></select>
            <textarea rows={2} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Why (kept in the regression history)" />
            <div className="bug-btns">
              <button className="btn small-btn primary" onClick={() => act(() => api.setRegressionResult(id, status, comment), 'Regression result saved.')}>Save result</button>
              {tc!.overridden && <button className="btn small-btn" onClick={() => act(() => api.resetRegressionResult(id), 'Back to the automation result.')}>Back to automation result</button>}
            </div>
          </div>

          <div className="field">
            <div className="field-label">Jira ticket</div>
            <div className="jira-form">
              <input value={jira} onChange={(e) => setJira(e.target.value)} placeholder="PROJ-123 or the issue link" />
              <button className="btn small-btn" disabled={jira.trim() === (tc!.jira_key ?? '')} onClick={() => act(() => api.setRegressionJira(id, jira), jira.trim() ? 'Jira ticket linked.' : 'Jira link removed.')}>{jira.trim() ? 'Link' : 'Unlink'}</button>
            </div>
          </div>

          {finding && (
            <div className="field">
              <div className="field-label">Promote to SIT</div>
              <p className="muted small">Copies this {tc!.status} result to the case's SIT status (as a logged tester correction), so it shows on the Bugs / Blocked tabs and in the Test Report. The next SIT run of the case replaces it.</p>
              <button className="btn small-btn danger" onClick={async () => (await confirmDialog({ title: `Mark ${id} as ${tc!.status} in SIT?`, message: `From Regression #${tc!.reg_no}. This replaces any SIT correction on the case and is logged in both histories.`, confirmLabel: 'Promote to SIT', danger: true }))
                && act(() => api.promoteToSit(id, comment), `Promoted to SIT as ${tc!.status}.`)}>Promote to SIT as {tc!.status}</button>
            </div>
          )}
        </>}
        {!ran && <p className="note">Not executed in regression yet.</p>}
        {msg && <p className="ts-msg">{msg}</p>}
        {err && <div className="error-bar">{err}</div>}

        <h4>Regression history</h4>
        <div className="note-form">
          <textarea rows={2} placeholder="Add a note to the regression history (kept permanently)…" value={note} onChange={(e) => setNote(e.target.value)} />
          <button className="btn small-btn primary" disabled={!note.trim()} onClick={() => act(() => api.addRegressionNote(id, note.trim()).then(() => setNote('')), 'Note added.')}>Add note</button>
        </div>
        {!items ? <p className="muted small">Loading…</p> : !items.length ? <p className="muted small">Nothing recorded yet.</p> : (
          <ul className="tl">
            {items.map((it, i) => {
              const [head, tone] = describe(it);
              return (
                <li key={i} className={tone}>
                  <span className="small"><b>{head}</b> <span className="muted">· {fmtTime(it.at)}</span>{it.screenshot && <> · <ShotLink file={it.screenshot} label="screenshot" /></>}</span>
                  {it.detail && <div className="detail">{it.detail}</div>}
                </li>
              );
            })}
          </ul>
        )}
      </aside>
    </div>
  );
}
