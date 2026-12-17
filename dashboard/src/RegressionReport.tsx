import { useEffect, useState } from 'react';
import { api, RegressionReport, RegressionChange } from './api';
import AutoReviewPanel from './AutoReview';
import ShotLink from './ShotLink';
import { statusLabel } from './status';

export const regBadge = (s: string) => <span className={'badge s-' + s.toLowerCase().replace(/\s+/g, '-')}>{statusLabel(s)}</span>;
export const fmtTime = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : '—');
export const fmtDur = (ms?: number | null) => {
  if (ms == null) return '—';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const secs = Math.round(ms / 1000);
  return `${Math.floor(secs / 60)} min ${secs % 60} s`;
};

// Execution report of one regression run (Regression #n): totals, pass rate, what changed since the previous regression
// run, issues opened / resolved by it, counts per module, the failures with their errors and every result.

const CHANGE_LABEL: Record<RegressionChange, string> = {
  regression: 'New failures (passed last time)', 'still-failing': 'Still failing', blocked: 'Newly blocked',
  fixed: 'Fixed (failed last time)', unblocked: 'Unblocked', new: 'Not in the previous run',
};
const CHANGE_TONE: Record<RegressionChange, string> = { regression: 'bad', 'still-failing': 'bad', blocked: 'warn', fixed: 'good', unblocked: 'good', new: '' };

export default function RegressionRunPanel({ runId, live, busy, onRerun, onOpenCase, onChanged, onClose }: {
  runId: number; live: boolean; busy: boolean; onRerun: () => void; onOpenCase: (id: string) => void; onChanged: () => void; onClose: () => void;
}) {
  const [rep, setRep] = useState<RegressionReport | null>(null);
  const [log, setLog] = useState<string | null>(null);
  useEffect(() => {
    let stop = false;
    const load = () => api.regressionReport(runId).then((r) => !stop && setRep(r)).catch(() => {});
    setRep(null); setLog(null); load();
    const t = live ? setInterval(load, 2000) : undefined;
    return () => { stop = true; if (t) clearInterval(t); };
  }, [runId, live]);
  // One last fetch when a live run finishes, so the final numbers show.
  useEffect(() => { if (!live) api.regressionReport(runId).then(setRep).catch(() => {}); }, [live, runId]);

  if (!rep) return <aside className="panel">Loading…</aside>;
  const { run, totals } = rep;
  const bad = rep.results.filter((r) => r.status === 'Failed' || r.status === 'Blocked' || r.status === 'Not Run');
  const pct = (n: number) => (totals.total ? `${(n / totals.total) * 100}%` : '0');
  const groups = (Object.keys(CHANGE_LABEL) as RegressionChange[]).map((k) => [k, rep.changes.filter((c) => c.kind === k)] as const).filter(([, l]) => l.length);

  return (
    <aside className="panel reg-report">
      <div className="panel-head">
        <h3>Regression #{run.reg_no} {regBadge(run.status)}</h3>
        <button className="icon" onClick={onClose}>✕</button>
      </div>
      <p className="muted small">
        {run.scope} · started {fmtTime(run.started_at)} · {run.finished_at ? `took ${fmtDur(run.durationMs)}` : 'running…'}
        {rep.previous ? ` · compared with Regression #${rep.previous.regNo} (${fmtTime(rep.previous.startedAt)})` : ' · first regression run, nothing to compare with'}
      </p>
      {run.error && <pre className="err">{run.error}</pre>}

      <div className="reg-stats">
        <Stat label="Total" value={totals.total} />
        <Stat label="Passed" value={totals.passed} tone="pass" />
        <Stat label="Failed" value={totals.failed} tone="fail" />
        <Stat label="Blocked" value={totals.blocked} tone="warn" />
        <Stat label="Not executed" value={totals.notRun + totals.pending} />
        <Stat label="Pass rate" value={rep.passRate == null ? '—' : `${rep.passRate}%`} hint={`of ${rep.executed} executed`} />
      </div>
      <div className="reg-bar-chart" role="img" aria-label={`${totals.passed} passed, ${totals.failed} failed, ${totals.blocked} blocked, ${totals.notRun + totals.pending} not executed`}>
        <span className="seg-pass" style={{ width: pct(totals.passed) }} />
        <span className="seg-fail" style={{ width: pct(totals.failed) }} />
        <span className="seg-warn" style={{ width: pct(totals.blocked) }} />
      </div>
      {totals.failed + totals.blocked + totals.notRun > 0 && run.status !== 'running' && (
        <button className="btn small-btn" disabled={busy} onClick={onRerun} title="Run the failed and blocked cases again inside this same regression run">↻ Rerun failed &amp; blocked</button>
      )}

      {rep.previous && (
        <>
          <h4>Changes since Regression #{rep.previous.regNo}</h4>
          {!groups.length ? <p className="muted small">Same results as last time.</p> : groups.map(([k, list]) => (
            <div key={k} className={'reg-change ' + CHANGE_TONE[k]}>
              <b>{CHANGE_LABEL[k]} ({list.length})</b>
              <div className="us-chips">
                {list.map((c) => <button key={c.id} className="badge us-chip" title={`${c.name}${c.from ? ` · ${statusLabel(c.from)} → ${statusLabel(c.to)}` : ''}`} onClick={() => onOpenCase(c.id)}>{c.id}</button>)}
              </div>
            </div>
          ))}
        </>
      )}

      {rep.issueEvents.length > 0 && (
        <>
          <h4>Regression issues from this run</h4>
          <ul className="reg-issue-list">
            {rep.issueEvents.map((e, i) => (
              <li key={i} className="small">
                <a href="#" className="mono" onClick={(ev) => { ev.preventDefault(); onOpenCase(e.id); }}>{e.id}</a> {e.kind} {e.type === 'resolved' ? (e.kind === 'Bug' ? 'resolved' : 'lifted') : e.type}
                {e.detail && <span className="muted"> · {e.detail}</span>}
              </li>
            ))}
          </ul>
        </>
      )}

      <h4>By module</h4>
      <table className="reg-modules">
        <thead><tr><th>Module</th><th>Total</th><th>Passed</th><th>Failed</th><th>Blocked</th><th>Not executed</th></tr></thead>
        <tbody>
          {rep.modules.map((m) => (
            <tr key={m.module}><td>{m.module}</td><td>{m.total}</td><td>{m.passed}</td><td>{m.failed || ''}</td><td>{m.blocked || ''}</td><td>{m.notRun || ''}</td></tr>
          ))}
        </tbody>
      </table>

      {bad.length > 0 && (
        <>
          <h4>Failed, blocked and not executed ({bad.length})</h4>
          {bad.map((r) => (
            <div key={r.id} className="reg-fail">
              <div><a href="#" className="mono" onClick={(e) => { e.preventDefault(); onOpenCase(r.id); }}>{r.id}</a> {regBadge(r.status)} {r.name}{r.overridden && <span className="muted small"> · corrected (automation: {statusLabel(r.auto_status ?? '')})</span>}</div>
              {r.detail && <pre className={r.status === 'Failed' ? 'err' : 'blocked-note'}>{r.detail}</pre>}
              {r.screenshot && <ShotLink file={r.screenshot} />}
            </div>
          ))}
        </>
      )}

      <details>
        <summary>All results ({rep.results.length})</summary>
        <table>
          <thead><tr><th>ID</th><th>Test case</th><th>Result</th><th>Time</th></tr></thead>
          <tbody>
            {rep.results.map((r) => (
              <tr key={r.id} className="click" onClick={() => onOpenCase(r.id)}>
                <td className="mono">{r.id}</td><td>{r.name}</td><td>{regBadge(r.status)}</td><td className="small">{fmtDur(r.duration_ms)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>

      {(totals.failed + totals.notRun > 0 || run.status === 'failed' || run.status === 'error') && <AutoReviewPanel runId={run.id} runStatus={run.status} onChanged={onChanged} />}
      <details onToggle={(e) => { if ((e.target as HTMLDetailsElement).open && log === null) api.run(runId).then((r) => setLog(r.log)).catch(() => setLog('')); }}>
        <summary>Console log</summary>
        <pre className="log">{log === null ? 'Loading…' : log || '(empty)'}</pre>
      </details>
    </aside>
  );
}

function Stat({ label, value, hint, tone }: { label: string; value: number | string; hint?: string; tone?: 'pass' | 'fail' | 'warn' }) {
  return (
    <div className={'reg-stat' + (tone ? ' ' + tone : '')}>
      <div className="card-label">{label}</div>
      <div className="reg-stat-value">{value}</div>
      {hint && <div className="muted small">{hint}</div>}
    </div>
  );
}
