import { useEffect, useState } from 'react';
import { api, AutoReview, ReviewVerdict } from './api';

const VERDICT: Record<ReviewVerdict, { label: string; cls: string }> = {
  'app-bug': { label: 'App bug', cls: 's-failed' },
  'automation-fixed': { label: 'Automation fixed', cls: 's-passed' },
  'automation-not-fixed': { label: 'Automation issue', cls: 's-blocked' },
  environment: { label: 'Environment', cls: 's-queued' },
  unsure: { label: 'Unsure', cls: '' },
};

const fmt = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : '—');

function Diff({ text }: { text: string }) {
  return (
    <pre className="log review-diff">
      {text.split('\n').map((l, i) => (
        <span key={i} className={l.startsWith('+++') || l.startsWith('---') || l.startsWith('diff ') ? 'diff-file' : l.startsWith('+') ? 'diff-add' : l.startsWith('-') ? 'diff-del' : l.startsWith('@@') ? 'diff-hunk' : undefined}>{l + '\n'}</span>
      ))}
    </pre>
  );
}

/** Run history → run panel: the auto-review report of this run, and "Review now". */
export default function AutoReviewPanel({ runId, runStatus, onChanged }: { runId: number; runStatus: string; onChanged: () => void }) {
  const [r, setR] = useState<AutoReview | null | undefined>(undefined);
  const [err, setErr] = useState<string | null>(null);
  const [marked, setMarked] = useState<Set<string>>(new Set());
  const load = () => api.autoReview(runId).then(setR).catch((e) => setErr(e.message));
  useEffect(() => { setR(undefined); setMarked(new Set()); load(); }, [runId]);
  const pending = r?.status === 'queued' || r?.status === 'running';
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [pending, runId]);

  const queue = async (autofix: boolean) => {
    setErr(null);
    try { setR(await api.queueReview(runId, autofix)); onChanged(); } catch (e) { setErr((e as Error).message); }
  };
  const markBlocked = async (id: string, reason: string) => {
    setErr(null);
    try { await api.setResult(id, 'Blocked', `Automation issue (auto-review of run #${runId}): ${reason}`); setMarked((m) => new Set(m).add(id)); onChanged(); }
    catch (e) { setErr((e as Error).message); }
  };

  if (r === undefined) return null;
  const canQueue = runStatus !== 'running' && !pending;
  return (
    <section className="review">
      <div className="review-head">
        <h4>Auto-review{r ? <> <span className={'badge ' + (r.status === 'done' ? 's-passed' : r.status === 'failed' ? 's-failed' : 's-running')}>{r.status === 'running' ? 'reviewing' : r.status}</span>{r.autofix && <span className="badge">auto-fix</span>}</> : null}</h4>
        {canQueue && (
          <span className="review-actions">
            <button className="btn small-btn" onClick={() => queue(false)} title="Claude Code reviews each failed case of this run (no file changes)">{r ? 'Review again' : 'Review now'}</button>
            <button className="btn small-btn" onClick={() => queue(true)} title="Review and let it fix automation issues under tests/">Review &amp; fix</button>
          </span>
        )}
      </div>
      {err && <p className="small fail-text">{err}</p>}
      {!r && <p className="muted small">Not reviewed. Turn on auto-review in Settings → Automation, or start one here.</p>}
      {r?.status === 'queued' && <p className="muted small">Waiting to start (the AI Terminal picks it up within ~20 s, once no run is active).</p>}
      {r?.status === 'running' && <p className="muted small">Claude Code is reviewing since {fmt(r.started_at)}. Follow it live in the AI Terminal: “{r.autofix ? 'Auto-fix' : 'Auto-review'} – run #{runId}”.</p>}
      {r && (r.status === 'done' || r.status === 'failed') && <>
        <p className="muted small">Finished {fmt(r.finished_at)}{r.cost_usd ? ` · $${r.cost_usd.toFixed(2)}` : ''} · full session in the AI Terminal history (“{r.autofix ? 'Auto-fix' : 'Auto-review'} – run #{runId}”).</p>
        {r.error && <pre className="blocked-note">{r.error}</pre>}
        {r.summary && <p className="pre small">{r.summary}</p>}
        {r.rerun && <p className="note small">{r.rerun}</p>}
        {r.cases.length > 0 && (
          <table className="review-cases">
            <thead><tr><th>ID</th><th>Verdict</th><th>Details</th></tr></thead>
            <tbody>
              {r.cases.map((c) => (
                <tr key={c.id}>
                  <td className="mono">{c.id}</td>
                  <td><span className={'badge ' + (VERDICT[c.verdict]?.cls ?? '')}>{VERDICT[c.verdict]?.label ?? c.verdict}</span></td>
                  <td className="small">
                    <div>{c.reason}</div>
                    {c.evidence && <div className="muted">Evidence: {c.evidence}</div>}
                    {c.fix && <div>Fix: {c.fix}</div>}
                    {c.verified && <div className="muted">Verified: {c.verified}</div>}
                    {c.suggestion && <div className="muted">Next: {c.suggestion}</div>}
                    {['automation-not-fixed', 'environment'].includes(c.verdict) && (
                      marked.has(c.id)
                        ? <div className="muted">Marked Blocked.</div>
                        : <button className="btn small-btn" onClick={() => markBlocked(c.id, c.reason)} title="Record this case as Blocked (not an app bug) with the reason as comment">Mark Blocked</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {r.changed_files.length > 0 && (
          <details open>
            <summary>Changed files ({r.changed_files.length}, uncommitted): {r.changed_files.join(', ')}</summary>
            <Diff text={r.diff} />
          </details>
        )}
        {r.denied.length > 0 && (
          <details>
            <summary>Refused by the policy ({r.denied.length})</summary>
            <ul className="small">{r.denied.map((d, i) => <li key={i}><span className="mono">{d.tool}</span> {d.detail}</li>)}</ul>
          </details>
        )}
      </>}
    </section>
  );
}
