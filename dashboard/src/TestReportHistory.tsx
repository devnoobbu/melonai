import { useEffect, useState } from 'react';
import { api, LockedReport, LockedReportSummary, ReportBottleneck, ReportBucket, ReportChange, ReportChangeKind, ReportComparison } from './api';

/**
 * Test Report → History: the locked daily reports (one per date, newest first). View one as it was locked, download its
 * sheet (one report at a time), compare two of them, and correct the wording of one (with a reason; the
 * numbers stay as they were locked).
 */
export const CHANGE_LABEL: Record<ReportChangeKind, string> = {
  regression: 'Regressions (passed before, failing now)', fixed: 'Fixed (failed before, passed now)', blocked: 'Newly blocked',
  unblocked: 'Unblocked', retest: 'Fix delivered, waiting for a retest', executed: 'Executed for the first time',
  other: 'Other status changes', added: 'New test cases', removed: 'No longer in the report',
};
const BUCKET: Record<ReportBucket, string> = { notStarted: 'Not Started', passed: 'Passed', failed: 'Failed', blocked: 'Blocked', inProgress: 'In Progress', retest: 'Retest', deferred: 'Deferred' };
export const day = (iso: string) => (iso ? new Date(iso.length === 10 ? `${iso}T00:00:00` : iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '');
export const at = (iso: string) => (iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
/** GET a workbook and save it under the server's file name. */
export async function download(url: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
  const name = decodeURIComponent(res.headers.get('content-disposition')?.match(/filename\*=UTF-8''([^;]+)/)?.[1] ?? 'Test Report.xlsx');
  save(await res.blob(), name);
  return name;
}

/** The status changes grouped by kind, the most important first. */
export function Changes({ changes, empty }: { changes: ReportChange[]; empty: string }) {
  if (!changes.length) return <p className="muted small">{empty}</p>;
  const by = new Map<ReportChangeKind, ReportChange[]>();
  for (const c of changes) by.set(c.kind, [...(by.get(c.kind) ?? []), c]);
  return (
    <ul className="rtm-facts small">
      {[...by.entries()].map(([k, cs]) => (
        <li key={k} className={k === 'regression' ? 'trh-bad' : k === 'fixed' ? 'trh-good' : ''}>
          <b>{CHANGE_LABEL[k]}</b> ({cs.length}): {cs.map((c, i) => (
            <span key={c.id} title={`${c.name} · ${c.module}`}>{i ? ', ' : ''}{c.id}{c.from && c.to ? <span className="muted"> {BUCKET[c.from]} → {BUCKET[c.to]}</span> : null}</span>
          ))}
        </li>
      ))}
    </ul>
  );
}

const periodOf = (r: { periodFrom: string; periodTo: string }) => `${r.periodFrom ? at(r.periodFrom) : 'Start of testing'} → ${at(r.periodTo)}`;

export default function TestReportHistory() {
  const [list, setList] = useState<LockedReportSummary[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [view, setView] = useState<LockedReport | null>(null);
  const [picked, setPicked] = useState<number[]>([]);
  const [cmp, setCmp] = useState<ReportComparison | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = () => api.lockedReports().then(setList).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);

  const run = (p: Promise<unknown>) => { setErr(null); setNote(null); p.catch((e) => setErr((e as Error).message)); };
  const get = (url: string) => run(download(url).then((n) => setNote(`Downloaded ${n}`)));
  const pick = (id: number) => setPicked(picked.includes(id) ? picked.filter((p) => p !== id) : [...picked.slice(-1), id]);
  const open = (id: number) => run(api.lockedReport(id).then((r) => { setCmp(null); setView(r); }));
  const compare = () => run(api.compareReports(picked[0], picked[1]).then((c) => { setView(null); setCmp(c); }));

  if (view) return <ReportView r={view} onBack={() => { setView(null); load(); }} onChange={setView} />;
  if (cmp) return <Comparison c={cmp} onBack={() => setCmp(null)} />;

  return (
    <>
      {err && <div className="error-bar">{err}</div>}
      <p className="muted small">Every generated report is locked here as it was: one per date, covering the time since the report before it.</p>
      {list && !list.length && <p className="note">No locked reports yet. Use <b>Generate &amp; lock</b> on the New report tab.</p>}
      {!!list?.length && <>
        <div className="report-head"><h4>Reports</h4>
          <button className="btn" disabled={picked.length !== 2} onClick={compare} title="Tick two reports to compare them">⇄ Compare {picked.length}/2</button>
        </div>
        <div className="trh-table">
          <table>
            <thead><tr><th /><th>Date</th><th>Period</th><th>Exec / Pass / Fail / Blk</th><th>Open defects</th><th>Changes</th><th /></tr></thead>
            <tbody>
              {list.map((r) => (
                <tr key={r.id} className={picked.includes(r.id) ? 'trh-picked' : ''}>
                  <td><input type="checkbox" checked={picked.includes(r.id)} onChange={() => pick(r.id)} aria-label={`Compare ${r.reportDate}`} /></td>
                  <td><b>{day(r.reportDate)}</b>{r.corrections > 0 && <div className="muted small">corrected</div>}{r.scope.length > 0 && <div className="muted small">{r.scope.join(', ')}</div>}</td>
                  <td className="small">{periodOf(r)}<div className="muted">{plural(r.executedInPeriod, 'case')} executed</div></td>
                  <td className="small">{r.executed} / {r.totals.passed} / {r.totals.failed + r.totals.retest} / {r.totals.blocked}<div className="muted">of {r.cases}</div></td>
                  <td>{r.openDefects}</td>
                  <td>{r.changes === null ? <span className="muted small">first</span> : r.changes}</td>
                  <td className="trh-actions"><button className="btn" onClick={() => open(r.id)}>View</button><button className="btn" title="Download this report's sheet" onClick={() => get(api.lockedReportUrl(r.id))}>⬇</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </>}
      {note && <div className="rtm-result small"><p>{note}</p></div>}
    </>
  );
}

function ReportView({ r, onBack, onChange }: { r: LockedReport; onBack: () => void; onChange: (r: LockedReport) => void }) {
  const [edit, setEdit] = useState(false);
  const [dateEdit, setDateEdit] = useState(false);
  const [newDate, setNewDate] = useState(r.reportDate);
  const [dateReason, setDateReason] = useState('');
  const [summary, setSummary] = useState(r.summary);
  const [bns, setBns] = useState<ReportBottleneck[]>(r.bottlenecks);
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const k = r.total;
  const executed = k.passed + k.failed + k.retest;

  const saveCorrection = () => {
    setErr(null);
    api.correctReport(r.id, { reason, summary, bottlenecks: bns }).then((n) => { onChange(n); setEdit(false); setReason(''); setNote('Correction saved. The report keeps its numbers; the newest wording is used in its sheet.'); })
      .catch((e) => setErr(e.message));
  };
  const saveDate = () => {
    setErr(null);
    api.correctReportDate(r.id, { reason: dateReason, reportDate: newDate }).then((n) => { onChange(n); setDateEdit(false); setDateReason(''); setNote(`Date corrected to ${day(n.reportDate)}. The original date stays in the corrections.`); })
      .catch((e) => setErr(e.message));
  };
  const [bugEdit, setBugEdit] = useState(false);
  const [bugReason, setBugReason] = useState('');
  const saveBugs = () => {
    setErr(null);
    api.addReportDefects(r.id, { reason: bugReason }).then((n) => { onChange(n); setBugEdit(false); setBugReason(''); setNote(`Jira bug tickets added: the Defect Summary now has ${n.defectTotals.total}. The addition is kept in the corrections.`); })
      .catch((e) => setErr(e.message));
  };
  const get = () => { setErr(null); download(api.lockedReportUrl(r.id)).then((n) => setNote(`Downloaded ${n}`)).catch((e) => setErr(e.message)); };

  return (
    <>
      <div className="report-head" style={{ marginTop: 0 }}>
        <button className="btn" onClick={onBack}>← All reports</button>
        <span className="report-actions"><button className="btn" onClick={get}>⬇ Download sheet</button>
          {!edit && <button className="btn" onClick={() => setEdit(true)}>✎ Correct wording</button>}
          {!dateEdit && <button className="btn" onClick={() => { setNewDate(r.reportDate); setDateEdit(true); }}>📅 Correct date</button>}
          {!bugEdit && <button className="btn" onClick={() => setBugEdit(true)}>🐞 Add Jira bugs</button>}</span>
      </div>
      {err && <div className="error-bar">{err}</div>}
      {dateEdit && (
        <div className="trh-range">
          <label><span className="field-label">Report date</span><input type="date" value={newDate} max={new Date().toLocaleDateString('en-CA')} onChange={(e) => setNewDate(e.target.value)} /></label>
          <label className="trh-reason"><span className="field-label">Reason (required, kept with the report)</span><input value={dateReason} onChange={(e) => setDateReason(e.target.value)} placeholder="e.g. generated the day after, belongs to 10/20" /></label>
          <button className="btn primary" disabled={!dateReason.trim() || !newDate || newDate === r.reportDate} onClick={saveDate}>Save date</button>
          <button className="btn" onClick={() => setDateEdit(false)}>Cancel</button>
        </div>
      )}
      {bugEdit && (
        <div className="trh-range">
          <label className="trh-reason"><span className="field-label">Adds every Bug ticket on the Jira board that is not in this report yet. Reason (required, kept with the report)</span><input value={bugReason} onChange={(e) => setBugReason(e.target.value)} placeholder="e.g. report listed only the tickets linked to a test case" /></label>
          <button className="btn primary" disabled={!bugReason.trim()} onClick={saveBugs}>Add tickets</button>
          <button className="btn" onClick={() => setBugEdit(false)}>Cancel</button>
        </div>
      )}
      <h4>🔒 {r.sheetName}</h4>
      <ul className="rtm-facts small">
        <li>Period: {periodOf(r)} · locked {at(r.periodTo)}</li>
        <li>Scope: {r.scope.names.length ? r.scope.names.join(', ') : 'all test cases'} · Testing status: <b>{r.info.status}</b>{r.info.phase ? ` · ${r.info.phase}` : ''}</li>
        <li><b>{executed} of {r.cases.length}</b> executed: {k.passed} passed, {k.failed} failed{k.retest ? `, ${k.retest} retest` : ''}, {k.blocked} blocked, {k.notStarted} not started · {plural(r.executedInPeriod.length, 'case')} executed in the period</li>
      </ul>

      <h4>Changes since {r.previous ? day(r.previous.reportDate) : 'the start'}</h4>
      {r.previous ? <Changes changes={r.changes} empty="No test case status changed." /> : <p className="muted small">The first locked report: the baseline for the next ones.</p>}

      <h4>Executive Summary</h4>
      {edit ? <textarea rows={12} value={summary} onChange={(e) => setSummary(e.target.value)} /> : <pre className="trh-pre">{r.summary}</pre>}

      <h4>Defect Summary <span className="muted small">({r.defectTotals.open} open, {r.defectTotals.total - r.defectTotals.open} resolved)</span></h4>
      {!r.defects.length ? <p className="muted small">{r.defectTotals.total ? 'No open defects; none closed in this period.' : 'No defects linked to Jira.'}</p> : (
        <table className="small"><thead><tr><th>Defect</th><th>Status</th><th>Assignee</th></tr></thead><tbody>
          {r.defects.map((d) => (
            <tr key={d.defectId}><td><b>{d.defectId}</b> {d.description}</td>
              <td>{d.status}{d.change === 'New' && <span className="trh-tag">new</span>}{d.was && <div className="muted">was {d.was}</div>}</td><td>{d.assignee}</td></tr>
          ))}
        </tbody></table>
      )}

      <h4>Bottlenecks &amp; strategic recommendations</h4>
      {edit ? <>
        {bns.map((b, i) => (
          <div key={i} className="report-bn">
            <div className="report-bn-head"><span className="field-label">Row {i + 1}</span><button className="icon" title="Remove this row" onClick={() => setBns(bns.filter((_, j) => j !== i))}>✕</button></div>
            {(['bottleneck', 'impact', 'recommendation'] as const).map((f) => (
              <label key={f}><span className="field-label">{f === 'bottleneck' ? 'Identified bottleneck' : f === 'impact' ? 'Impact' : 'Strategic recommendation'}</span>
                <textarea rows={2} value={b[f]} onChange={(e) => setBns(bns.map((x, j) => (j === i ? { ...x, [f]: e.target.value } : x)))} /></label>
            ))}
          </div>
        ))}
        <button className="btn" onClick={() => setBns([...bns, { bottleneck: '', impact: '', recommendation: '' }])}>+ Add row</button>
        <label className="trh-reason"><span className="field-label">Reason for the correction (required, kept with the report)</span><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. wrong module named in the summary" /></label>
        <div className="editor-btns">
          <button className="btn primary" disabled={!reason.trim() || !summary.trim()} onClick={saveCorrection}>Save correction</button>
          <button className="btn" onClick={() => { setEdit(false); setSummary(r.summary); setBns(r.bottlenecks); }}>Cancel</button>
        </div>
      </> : !r.bottlenecks.length ? <p className="muted small">None identified.</p> : (
        <ul className="rtm-facts small">{r.bottlenecks.map((b, i) => <li key={i}><b>{b.bottleneck}</b>{b.impact && <> · {b.impact}</>}{b.recommendation && <div className="muted">→ {b.recommendation}</div>}</li>)}</ul>
      )}

      {(r.corrections.length > 0 || r.dateCorrections.length > 0 || r.defectAdditions.length > 0) && <>
        <h4>Corrections</h4>
        <ul className="rtm-facts small">
          {r.defectAdditions.map((c) => <li key={`j${c.id}`}>{at(c.at)}: added {plural(c.keys.length, 'Jira ticket')} ({c.keys.join(', ')}): {c.reason}</li>)}
          {r.dateCorrections.map((c) => <li key={`d${c.id}`}>{at(c.at)}: date {day(c.from)} → {day(c.to)}: {c.reason}</li>)}
          {r.corrections.map((c) => <li key={c.id}>{at(c.at)}: {c.reason}</li>)}
        </ul>
      </>}
      {note && <div className="rtm-result small"><p>{note}</p></div>}
    </>
  );
}

function Comparison({ c, onBack }: { c: ReportComparison; onBack: () => void }) {
  const rows: [string, (s: ReportComparison['older']) => number][] = [
    ['Test cases', (s) => s.cases], ['Executed', (s) => s.executed], ['Passed', (s) => s.totals.passed], ['Failed', (s) => s.totals.failed],
    ['Retest', (s) => s.totals.retest], ['Blocked', (s) => s.totals.blocked], ['Not started', (s) => s.totals.notStarted], ['Open defects', (s) => s.openDefects],
  ];
  const sameScope = c.older.scope.join('|') === c.newer.scope.join('|');
  return (
    <>
      <button className="btn" onClick={onBack}>← All reports</button>
      <h4>{day(c.older.reportDate)} → {day(c.newer.reportDate)}</h4>
      {!sameScope && <p className="note small">The two reports cover different groups ({c.older.scope.join(', ') || 'all'} vs {c.newer.scope.join(', ') || 'all'}): cases outside one of them show as new / no longer in the report.</p>}
      <table className="small">
        <thead><tr><th /><th>{day(c.older.reportDate)}</th><th>{day(c.newer.reportDate)}</th><th>Change</th></tr></thead>
        <tbody>{rows.map(([label, f]) => {
          const d = f(c.newer) - f(c.older);
          return <tr key={label}><td>{label}</td><td>{f(c.older)}</td><td>{f(c.newer)}</td><td className={d ? 'trh-delta' : 'muted'}>{d > 0 ? `+${d}` : d}</td></tr>;
        })}</tbody>
      </table>
      <h4>Test case status changes</h4>
      <Changes changes={c.changes} empty="No test case status changed between these reports." />
      <h4>Defect changes</h4>
      {!c.defects.length ? <p className="muted small">No defect changed status.</p> : (
        <ul className="rtm-facts small">{c.defects.map((d) => <li key={d.defectId}><b>{d.defectId}</b>: {d.from ? `${d.from} → ${d.to}` : `new (${d.to})`}</li>)}</ul>
      )}
    </>
  );
}
