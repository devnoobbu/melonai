import { useEffect, useRef, useState } from 'react';
import { api, CaseGroup, ReportBottleneck, ReportInfo, ReportPlan } from './api';
import { usePersisted } from './usePersisted';
import { ai, ServiceDown } from './terminal/client';
import TestReportHistory, { Changes, at, day, download, save } from './TestReportHistory';
import { confirmDialog } from './Dialog';

/**
 * Export results → Test Report: the team's Test Report Template (newest one in Melon Chat → Project knowledge) filled
 * from the dashboard. The counts, rates and the defect list (bugs linked to Jira only) come from the cases of the chosen groups (none = all) and
 * their latest result; the project information, Executive Summary and Bottlenecks are filled in here (drafts from the
 * same data, editable, or worded by a background Claude Code run kept read-only in Melon Chat → History).
 * Daily reports: a report covers the time since the last locked one. "Generate & lock" saves today's report (one per
 * date) and starts the next period; the History tab holds the locked reports.
 */
const DRAFT_TIMEOUT_MS = 3 * 60_000;
const POLL_MS = 2000;
const PHASES = ['System Integration Testing (SIT)', 'User Acceptance Testing (UAT)', 'Regression Testing', 'Smoke Testing'];
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Claude's reply: the first JSON object in the text, as { summary, bottlenecks }. */
function parseDraft(text: string): { summary: string; bottlenecks: ReportBottleneck[] } | null {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const j = JSON.parse(text.slice(start, end + 1));
    const summary = String(j?.summary ?? '').trim();
    const bottlenecks = (Array.isArray(j?.bottlenecks) ? j.bottlenecks : []).map((b: any) => ({
      bottleneck: String(b?.bottleneck ?? '').trim(), impact: String(b?.impact ?? '').trim(), recommendation: String(b?.recommendation ?? '').trim(),
    })).filter((b: ReportBottleneck) => b.bottleneck || b.impact || b.recommendation);
    return summary || bottlenecks.length ? { summary, bottlenecks } : null;
  } catch { return null; }
}

export default function TestReport({ groups, onClose }: { groups: CaseGroup[]; onClose: () => void }) {
  const [picked, setPicked] = usePersisted<number[]>('report.groups', []);
  const [info, setInfo] = usePersisted<ReportInfo>('report.info', { projectName: '', testLead: '', phase: '', plannedStart: '', plannedEnd: '' });
  const [tab, setTab] = useState<'new' | 'history'>('new');
  const [refresh, setRefresh] = useState(0); // a new plan after locking
  const [status, setStatus] = useState(''); // '' = the suggested one
  const [actualStart, setActualStart] = useState<string | null>(null); // null = from the runs
  const [actualEnd, setActualEnd] = useState('');
  const [plan, setPlan] = useState<ReportPlan | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [summary, setSummary] = useState('');
  const [bottlenecks, setBottlenecks] = useState<ReportBottleneck[]>([]);
  const edited = useRef(false); // the tester changed the drafts: a new plan does not overwrite them
  const [name, setName] = useState('');
  const [phase, setPhase] = useState<'idle' | 'drafting' | 'building' | 'locking'>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [note, setNote] = useState<string | null>(null);

  const chosen = groups.filter((g) => picked.includes(g.id));
  const ids = chosen.map((g) => g.id);
  const [reportDay, setReportDay] = useState(''); // '' = today
  const key = `${ids.join(',')}|${info.plannedEnd}|${reportDay}|${refresh}`;

  useEffect(() => {
    let live = true;
    setErr(null);
    api.reportPlan({ groupIds: ids, reportDate: reportDay || undefined, info: { plannedEnd: info.plannedEnd } }).then((p) => {
      if (!live) return;
      setPlan(p);
      if (!edited.current) { setSummary(p.summary); setBottlenecks(p.bottlenecks); }
    }).catch((e) => live && setErr(e.message));
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (phase !== 'drafting') return;
    const start = Date.now();
    const t = setInterval(() => setElapsed(Math.round((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(t);
  }, [phase]);

  const busy = phase !== 'idle';
  const set = (patch: Partial<ReportInfo>) => setInfo({ ...info, ...patch });
  const toggle = (id: number) => setPicked(picked.includes(id) ? picked.filter((p) => p !== id) : [...picked, id]);
  const editSummary = (v: string) => { edited.current = true; setSummary(v); };
  const editRow = (i: number, patch: Partial<ReportBottleneck>) => { edited.current = true; setBottlenecks(bottlenecks.map((b, j) => (j === i ? { ...b, ...patch } : b))); };
  const resetDrafts = () => { if (plan) { edited.current = false; setSummary(plan.summary); setBottlenecks(plan.bottlenecks); setNote(null); } };
  const groupLabel = chosen.length ? chosen.map((g) => g.name).join(' and ') : '';
  const reportDate = plan?.reportDate ?? '';
  const defaultName = `${groupLabel ? `${groupLabel} ` : 'Melon QA '}Test Report ${reportDate}`;
  const copyPrevious = () => { if (plan?.previous) { edited.current = true; setBottlenecks(plan.previous.bottlenecks.map((b) => ({ ...b }))); } };

  const draftWithClaude = async () => {
    if (!plan) return;
    setPhase('drafting'); setElapsed(0); setNote(null); setErr(null);
    let run: string | null = null;
    try {
      const { id } = await ai.autoRun({ kind: 'test-report', label: 'Test Report', title: `Test Report wording – ${day(reportDate)}`, system: plan.prompt.system, prompt: plan.prompt.text });
      run = id;
      const until = Date.now() + DRAFT_TIMEOUT_MS;
      let text = '';
      for (;;) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        const s = await ai.autoRunState(id);
        if (s.done) { if (!s.ok) throw new Error(s.error ?? 'Claude Code did not answer'); text = s.text; break; }
        if (Date.now() > until) { await ai.stop(id).catch(() => {}); throw new Error(`no answer within ${DRAFT_TIMEOUT_MS / 60_000} minutes`); }
      }
      const d = parseDraft(text);
      if (!d) throw new Error("Claude's answer could not be read");
      edited.current = true;
      if (d.summary) setSummary(d.summary);
      if (d.bottlenecks.length) setBottlenecks(d.bottlenecks);
      setNote('Drafted by Claude Code: check the wording before you download.');
      await ai.autoRunNote(id, { level: 'success', title: 'Applied to the Test Report dialog', body: `Executive Summary${d.bottlenecks.length ? ` and ${plural(d.bottlenecks.length, 'bottleneck row')}` : ''} filled in for review.` }).catch(() => {});
    } catch (e) {
      const msg = e instanceof ServiceDown ? 'the Melon Chat service is not running' : (e as Error).message;
      setNote(`Claude draft not used: ${msg}. The drafts from the data are kept.`);
      if (run) await ai.autoRunNote(run, { level: 'warning', title: 'Not applied', body: msg }).catch(() => {});
    } finally { setPhase('idle'); }
  };

  const request = () => ({
    groupIds: ids, name, summary, bottlenecks, reportDate: reportDay || undefined,
    info: { ...info, status: status || plan?.suggestedStatus, actualStart: actualStart ?? plan?.actualStart ?? '', actualEnd },
  });
  const generate = async () => {
    setPhase('building'); setErr(null);
    try {
      const out = await api.reportExport(request());
      save(out.blob, out.name);
      setNote(`Downloaded ${out.name} (draft, not locked)`);
    } catch (e) { setErr((e as Error).message); }
    finally { setPhase('idle'); }
  };
  const lock = async () => {
    if (!plan) return;
    if (!(await confirmDialog({ title: `Generate and lock the report for ${day(plan.reportDate)}?`, message: 'It is saved as it is now and cannot be changed afterwards (only its wording can be corrected, with a reason). Only one report per date; results from now on go into the next report.', confirmLabel: 'Generate and lock' }))) return;
    setPhase('locking'); setErr(null); setNote(null);
    try {
      const r = await api.reportLock(request());
      const file = await download(api.lockedReportUrl(r.id));
      edited.current = false;
      setRefresh((n) => n + 1);
      setNote(`🔒 Report for ${day(r.reportDate)} locked at ${at(r.periodTo)} and downloaded (${file}). It is in the History tab.`);
    } catch (e) { setErr((e as Error).message); }
    finally { setPhase('idle'); }
  };

  return (
    <div className="overlay" onClick={() => !busy && onClose()}>
      <aside className="drawer export-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h3>Test Report</h3><button className="icon" onClick={onClose}>✕</button></div>
        <div className="tabs">
          <button className={tab === 'new' ? 'on' : ''} onClick={() => setTab('new')} disabled={busy}>New report</button>
          <button className={tab === 'history' ? 'on' : ''} onClick={() => setTab('history')} disabled={busy}>🔒 History</button>
        </div>
        {tab === 'history' ? <TestReportHistory /> : <>
        <p className="muted small">The Test Report (daily status report) with its fields filled: project information, Executive Summary, the execution summary per module with the rates and chart, the defect list and the bottlenecks.</p>
        {err && <div className="error-bar">{err}</div>}

        {plan && <>
          <div className={'trh-period' + (plan.lockedToday ? ' locked' : '')}>
            {plan.lockedToday
              ? <><b>🔒 Today's report ({day(plan.reportDate)}) is locked</b> since {at(plan.lockedToday.lockedAt)}. Results from then on go into the next report; you can still preview and download a draft.</>
              : <><b>Report for {day(plan.reportDate)}</b> · covers {plan.previous ? <>since the last report ({day(plan.previous.reportDate)}, locked {at(plan.previous.lockedAt)})</> : 'everything since the start of testing (first report)'} up to now.</>}
          </div>
          <h4>Template</h4>
          <p className="small"><b>{plan.template.name}</b> <span className="muted">· uploaded {day(plan.template.uploadedAt)} · newest in Melon Chat → Project knowledge</span></p>
        </>}

        <h4>Groups</h4>
        {!groups.length ? <p className="note">No groups yet: the report covers every test case.</p> : (
          <div className="export-groups">
            {groups.map((g) => (
              <label key={g.id} className={'chip' + (ids.includes(g.id) ? ' on' : '')}>
                <input type="checkbox" checked={ids.includes(g.id)} onChange={() => toggle(g.id)} disabled={busy} /> {g.name} <span className="chip-count">{g.count}</span>
              </label>
            ))}
            {ids.length > 0 && <button className="btn" onClick={() => setPicked([])} disabled={busy}>Clear (all test cases)</button>}
          </div>
        )}

        <h4>Project information</h4>
        <div className="report-grid">
          <label><span className="field-label">Report date</span><input type="date" value={reportDay || plan?.reportDate || ''} max={new Date().toLocaleDateString('en-CA')} onChange={(e) => setReportDay(e.target.value)} disabled={busy} /></label>
          <label><span className="field-label">Project name</span><input value={info.projectName} onChange={(e) => set({ projectName: e.target.value })} disabled={busy} /></label>
          <label><span className="field-label">Test lead</span><input value={info.testLead} placeholder={plan?.testLead || 'QA'} onChange={(e) => set({ testLead: e.target.value })} disabled={busy} /></label>
          <label><span className="field-label">Testing phase</span><input list="report-phases" value={info.phase} placeholder="e.g. System Integration Testing (SIT)" onChange={(e) => set({ phase: e.target.value })} disabled={busy} />
            <datalist id="report-phases">{PHASES.map((p) => <option key={p} value={p} />)}</datalist></label>
          <label><span className="field-label">Planned start date</span><input type="date" value={info.plannedStart} onChange={(e) => set({ plannedStart: e.target.value })} disabled={busy} /></label>
          <label><span className="field-label">Planned end date</span><input type="date" value={info.plannedEnd} onChange={(e) => set({ plannedEnd: e.target.value })} disabled={busy} /></label>
          <label><span className="field-label">Actual start date</span><input type="date" value={actualStart ?? plan?.actualStart ?? ''} onChange={(e) => setActualStart(e.target.value)} disabled={busy} /></label>
          <label><span className="field-label">Actual end date</span><input type="date" value={actualEnd} onChange={(e) => setActualEnd(e.target.value)} disabled={busy} /></label>
          <label className="report-wide"><span className="field-label">Testing status</span>
            <select value={status} onChange={(e) => setStatus(e.target.value)} disabled={busy}>
              <option value="">{plan ? `${plan.suggestedStatus} (suggested)` : 'Suggested'}</option>
              {(plan?.statuses ?? []).map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            {plan && !status && <span className="muted small"> {plan.suggestedStatus}: {plan.statusWhy}</span>}
          </label>
        </div>
        <p className="muted small">Actual start = the first execution of these cases. Actual end is filled when the status is Completed (left empty: the last execution).</p>

        {plan && <>
          <h4>What will be filled</h4>
          <ul className="rtm-facts small">
            {plan.carriedOver > 0 && <li><b>{plural(plan.carriedOver, 'test case')}</b> carried over from earlier sprints into {plan.sprint}: failed ones count as Retest, blocked / not started ones as Deferred until they are executed in this sprint</li>}
            <li><b>{plural(plan.cases, 'test case')}</b> in {plural(plan.modules.length, 'module')}: {plan.executed} executed ({plan.totals.passed} passed, {plan.totals.failed} failed{plan.totals.retest ? `, ${plan.totals.retest} waiting for a retest` : ''}), {plan.totals.blocked} blocked, {plan.totals.notStarted} not started{plan.totals.deferred ? `, ${plan.totals.deferred} deferred (locked)` : ''}</li>
            <li>{plural(plan.executedInPeriod, 'case')} executed {plan.previous ? 'since the last report' : 'so far'}{plan.lastExecution && !plan.executedInPeriod ? ` (last execution: ${day(plan.lastExecution)})` : ''}</li>
            {(plan.activity.created.length > 0 || plan.activity.edited.length > 0 || plan.activity.storiesNew.length > 0 || plan.activity.storiesChanged.length > 0) &&
              <li>Test preparation: {[plan.activity.created.length && `${plural(plan.activity.created.length, 'case')} written`, plan.activity.edited.length && `${plural(plan.activity.edited.length, 'case')} updated`,
                plan.activity.storiesNew.length && `${plan.activity.storiesNew.length} user stor${plan.activity.storiesNew.length === 1 ? 'y' : 'ies'} added`, plan.activity.storiesChanged.length && `${plan.activity.storiesChanged.length} user stor${plan.activity.storiesChanged.length === 1 ? 'y' : 'ies'} updated`].filter(Boolean).join(', ')}</li>}
            <li>Defect Summary: {plan.defects.total ? <>{plural(plan.defects.total, 'Jira defect')} ({plan.defects.open} open, {plan.defects.total - plan.defects.open} resolved); {plural(plan.defects.shown, 'row')} listed{plan.previous ? ` (open ones + ${plan.defects.closedInPeriod} closed since the last report)` : ''}</> : 'no defects linked to Jira'} <span className="muted">· only bugs linked to a Jira ticket are listed</span></li>
            <li className="muted">Executed = Passed + Failed + Retest. Retest = a failed case whose Jira ticket is done. Deferred = a locked case without a result.</li>
          </ul>
          {plan.previous && <>
            <h4>Changes since the last report ({day(plan.previous.reportDate)})</h4>
            <Changes changes={plan.changes} empty="No test case status changed since the last report." />
          </>}
        </>}

        <div className="report-head"><h4>Executive Summary</h4>
          <span className="report-actions">
            <button className="btn" onClick={draftWithClaude} disabled={busy || !plan} title="Words the Executive Summary and Bottlenecks from the facts above; runs in the background (about a minute) and is kept in Melon Chat → History">
              {phase === 'drafting' ? <><span className="ts-spin" /> Claude is writing… {elapsed}s</> : '✨ Draft with Claude Code'}
            </button>
            <button className="btn" onClick={resetDrafts} disabled={busy || !plan}>Reset to data draft</button>
          </span>
        </div>
        <textarea rows={12} value={summary} onChange={(e) => editSummary(e.target.value)} disabled={busy} />

        <div className="report-head"><h4>Bottlenecks &amp; strategic recommendations</h4>
          <span className="report-actions">
            {!!plan?.previous?.bottlenecks.length && <button className="btn" onClick={copyPrevious} disabled={busy} title="Replace the rows below with the bottlenecks of the last locked report, to update the ones that still apply">↺ Use last report's rows ({plan.previous.bottlenecks.length})</button>}
            <button className="btn" onClick={() => { edited.current = true; setBottlenecks([...bottlenecks, { bottleneck: '', impact: '', recommendation: '' }]); }} disabled={busy}>+ Add row</button>
          </span>
        </div>
        <p className="muted small">What blocks or slows testing now. Keep the rows that still apply, drop the solved ones; about 5 rows at most.</p>
        {!bottlenecks.length && <p className="muted small">None: the report says "None identified."</p>}
        {bottlenecks.map((b, i) => (
          <div key={i} className="report-bn">
            <div className="report-bn-head"><span className="field-label">Row {i + 1}</span>
              <button className="icon" title="Remove this row" onClick={() => { edited.current = true; setBottlenecks(bottlenecks.filter((_, j) => j !== i)); }} disabled={busy}>✕</button></div>
            <label><span className="field-label">Identified bottleneck</span><textarea rows={2} value={b.bottleneck} onChange={(e) => editRow(i, { bottleneck: e.target.value })} disabled={busy} /></label>
            <label><span className="field-label">Impact</span><textarea rows={2} value={b.impact} onChange={(e) => editRow(i, { impact: e.target.value })} disabled={busy} /></label>
            <label><span className="field-label">Strategic recommendation</span><textarea rows={2} value={b.recommendation} onChange={(e) => editRow(i, { recommendation: e.target.value })} disabled={busy} /></label>
          </div>
        ))}

        <h4>File name</h4>
        <input className="export-name" type="text" name="report-file-name" autoComplete="off" spellCheck={false}
          data-lpignore="true" data-1p-ignore="true" data-form-type="other" value={name} onChange={(e) => setName(e.target.value)} placeholder={defaultName} disabled={busy} />
        <p className="muted small">Leave empty for the default: <b>{defaultName}.xlsx</b></p>

        <div className="editor-btns">
          <button className="btn primary" disabled={busy || !plan || !!plan.lockedToday} onClick={lock}
            title={plan?.lockedToday ? "Today's report is already locked: only one report per date" : 'Saves this report for today as it is now (cannot be changed afterwards) and downloads it'}>
            {phase === 'locking' ? <><span className="ts-spin" /> Locking…</> : '🔒 Generate & lock'}
          </button>
          <button className="btn" disabled={busy || !plan} onClick={generate} title="Downloads the report as it is now, without saving or locking it">
            {phase === 'building' ? <><span className="ts-spin" /> Building the report…</> : '⬇ Download draft'}
          </button>
          <button className="btn" onClick={onClose} disabled={busy}>Close</button>
        </div>
        {note && <div className="rtm-result small"><p>{note}</p></div>}
        </>}
      </aside>
    </div>
  );
}
