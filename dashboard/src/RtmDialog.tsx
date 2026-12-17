import { useEffect, useState } from 'react';
import { api, RtmExport, RtmPlan, RtmSummary } from './api';
import { at } from './TestReportHistory';
import { usePersisted } from './usePersisted';
import { ai, ServiceDown } from './terminal/client';

/**
 * Export results → RTM: the BA's Requirements Traceability Matrix (newest one in AI Terminal → Project knowledge)
 * with the QA columns filled from the test cases' Requirement IDs and latest results. With "Scenario wording by Claude
 * Code" on, a background Claude Code run (kept read-only in the AI Terminal history) groups each requirement's cases
 * into test scenarios for column K; if it fails or takes too long, the plain Feature lines are used instead.
 */
const WORDING_TIMEOUT_MS = 3 * 60_000;
const POLL_MS = 2000;
const LEVEL_ORDER = ['Met', 'Partially Met', 'Not Met', 'Not tested'];
const LEVEL_CLASS: Record<string, string> = { Met: 's-passed', 'Partially Met': 's-blocked', 'Not Met': 's-failed', 'Not tested': '' };
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Runs the wording in the AI Terminal and waits for Claude's reply. Throws with a readable reason. */
async function claudeWording(plan: RtmPlan, onRun: (id: string) => void): Promise<{ id: string; text: string }> {
  const { id } = await ai.autoRun({
    kind: 'rtm-wording', label: 'RTM', title: `RTM wording – ${day(new Date().toISOString())}`,
    system: plan.prompt.system, prompt: plan.prompt.text,
  });
  onRun(id);
  const until = Date.now() + WORDING_TIMEOUT_MS;
  for (;;) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    const s = await ai.autoRunState(id);
    if (s.done) {
      if (!s.ok) throw Object.assign(new Error(s.error ?? 'Claude Code did not answer'), { runId: id });
      return { id, text: s.text };
    }
    if (Date.now() > until) {
      await ai.stop(id).catch(() => {});
      throw Object.assign(new Error(`no answer within ${WORDING_TIMEOUT_MS / 60_000} minutes`), { runId: id });
    }
  }
}

function summaryText(s: RtmSummary, wordingProblem: string | null) {
  const parts = [];
  if (s.worded) parts.push(`${plural(s.worded, 'requirement')} worded by Claude`);
  if (s.featureLines) parts.push(`${plural(s.featureLines, 'requirement')} with Feature lines`);
  const notes = [];
  if (s.dropped) notes.push(`${plural(s.dropped, 'case ID')} from Claude dropped (not a case of that requirement, or listed twice)`);
  if (s.filledIn) notes.push(`${plural(s.filledIn, 'case')} Claude left out put on Feature lines`);
  if (s.wordingUnreadable) notes.push("Claude's answer could not be read, so Feature lines were used");
  if (wordingProblem) notes.push(`Claude wording not used: ${wordingProblem}`);
  return { done: parts.join(' · '), notes };
}

export default function RtmDialog({ onClose }: { onClose: () => void }) {
  const [plan, setPlan] = useState<RtmPlan | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [useClaude, setUseClaude] = usePersisted('rtm.claude', true);
  const [name, setName] = useState('');
  const [phase, setPhase] = useState<'idle' | 'wording' | 'building' | 'done'>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [runId, setRunId] = useState<string | null>(null);
  const [result, setResult] = useState<{ file: string; done: string; notes: string[] } | null>(null);

  const [history, setHistory] = useState<RtmExport[] | null>(null);
  const [historyErr, setHistoryErr] = useState('');
  const loadHistory = () => api.rtmExports().then(setHistory).catch((e) => setHistoryErr(e.message));

  useEffect(() => { api.rtmPlan().then(setPlan).catch((e) => setErr(e.message)); loadHistory(); }, []);
  useEffect(() => {
    if (phase !== 'wording') return;
    const start = Date.now();
    const t = setInterval(() => setElapsed(Math.round((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(t);
  }, [phase]);

  const defaultName = `Requirements Traceability Matrix ${new Date().toISOString().slice(0, 10)}`;
  const busy = phase === 'wording' || phase === 'building';

  const generate = async () => {
    if (!plan) return;
    setErr(null); setResult(null); setRunId(null); setElapsed(0);
    let wording = '', problem: string | null = null, run: string | null = null;
    if (useClaude && plan.mapped) {
      setPhase('wording');
      try {
        const r = await claudeWording(plan, setRunId);
        wording = r.text; run = r.id;
      } catch (e) {
        problem = e instanceof ServiceDown ? 'the AI Terminal service is not running' : (e as Error).message;
        run = (e as { runId?: string }).runId ?? null;
      }
    }
    setPhase('building');
    try {
      const out = await api.rtmExport({ name, wording });
      save(out.blob, out.name);
      const s = summaryText(out.summary, problem);
      setResult({ file: out.name, ...s });
      setPhase('done');
      loadHistory();
      if (run) {
        await ai.autoRunNote(run, {
          level: problem || out.summary.wordingUnreadable ? 'warning' : out.summary.dropped || out.summary.filledIn ? 'info' : 'success',
          title: problem || out.summary.wordingUnreadable ? 'Not applied: Feature lines used instead' : `Applied to ${out.name}`,
          body: [s.done, ...s.notes].filter(Boolean).join('\n'),
        }).catch(() => {});
      }
    } catch (e) {
      setErr((e as Error).message);
      setPhase('idle');
    }
  };

  return (
    <div className="overlay" onClick={() => !busy && onClose()}>
      <aside className="drawer export-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h3>RTM</h3><button className="icon" onClick={onClose} title={busy ? 'Close (the export keeps going and downloads when ready)' : 'Close'}>✕</button></div>
        <p className="muted small">The Requirements Traceability Matrix with the QA columns filled: Test Case No., Test Case details, Compliance Level and Remarks. Rows are matched by code (column A) with the test cases' Requirement IDs (Jira keys through their story's BRD code); the BA and SA columns and the rows stay as they are in the template.</p>
        {err && <div className="error-bar">{err}</div>}

        {!plan ? (!err && <p className="muted small">Loading…</p>) : (
          <>
            <h4>Template</h4>
            <p className="small"><b>{plan.template.name}</b> <span className="muted">· uploaded {day(plan.template.uploadedAt)} · {plural(plan.rows, 'requirement row')}</span></p>
            <p className="muted small">The newest RTM in AI Terminal → Project knowledge. Upload a newer one there when the BA updates it.</p>

            <h4>What will be filled</h4>
            <ul className="rtm-facts small">
              <li><b>{plural(plan.mapped, 'requirement')}</b> with test cases ({plural(plan.cases, 'case')})</li>
              {plan.notInRtm.length > 0 && <li>No matching row in the RTM (left out, no rows are added): {plan.notInRtm.map((x, i) => <span key={x.code}>{i ? '; ' : ''}<b>{x.code}</b> ({x.cases})</span>)}<br /><span className="muted">Give the story a BRD code in User stories to map its cases.</span></li>}
              {plan.noCases.length > 0 && <li className="muted">No test cases yet: {plan.noCases.join(', ')}</li>}
              {!plan.remarks && <li className="muted">Remarks are left empty (Settings → Export results)</li>}
              {plan.unlinked.length > 0 &&<li className="muted">Cases without a Requirement ID (left out): {plan.unlinked.join(', ')}</li>}
            </ul>

            <label className="rtm-check">
              <input type="checkbox" checked={useClaude} onChange={(e) => setUseClaude(e.target.checked)} disabled={busy} />
              <span><b>Scenario wording by Claude Code</b><br />
                <span className="muted small">Groups each requirement's cases into test scenarios for Test Case details. Runs in the background (about a minute) and is kept read-only in AI Terminal → History. Off: one line per Feature.</span></span>
            </label>

            <h4>File name</h4>
            <input className="export-name" type="text" name="rtm-file-name" autoComplete="off" spellCheck={false}
              data-lpignore="true" data-1p-ignore="true" data-form-type="other" value={name} onChange={(e) => setName(e.target.value)} placeholder={defaultName} disabled={busy} />
            <p className="muted small">Leave empty for the default: <b>{defaultName}.xlsx</b></p>

            <div className="editor-btns">
              <button className="btn primary" disabled={busy || !plan.mapped} onClick={generate}>
                {phase === 'wording' ? <><span className="ts-spin" /> Claude is writing the scenarios… {elapsed}s</>
                  : phase === 'building' ? <><span className="ts-spin" /> Building the workbook…</> : '⬇ Generate RTM'}
              </button>
              <button className="btn" onClick={onClose}>{phase === 'done' ? 'Close' : 'Cancel'}</button>
            </div>
            {phase === 'wording' && <p className="muted small">Running in the background{runId ? ' as an Auto chat in AI Terminal → History' : ''}. You can close this panel; the file downloads when it is ready.</p>}
            {result && (
              <div className="rtm-result small">
                <p><b>Downloaded {result.file}</b></p>
                {result.done && <p>{result.done}</p>}
                {result.notes.map((n) => <p key={n} className="muted">{n}</p>)}
              </div>
            )}
          </>
        )}

        <h4>Previous exports</h4>
        <p className="muted small">Each RTM as it was downloaded, with the results of that moment.</p>
        {historyErr ? <p className="note">{historyErr}</p>
          : !history ? <p className="muted small">Loading…</p>
          : !history.length ? <p className="muted small">No exports yet. Every RTM you download is kept here.</p>
          : (
            <ul className="export-history">
              {history.map((h) => (
                <li key={h.id}>
                  <div className="export-history-main">
                    <b title={h.file_name}>{h.file_name}</b>
                    <span className="muted small">{at(h.created_at)} · {plural(h.mapped, 'requirement')} · {plural(h.cases, 'case')} · {h.worded ? 'Claude wording' : 'Feature lines'}</span>
                    <span className="export-history-counts">
                      {LEVEL_ORDER.filter((l) => h.levels[l]).map((l) => (
                        <span key={l} className={`badge ${LEVEL_CLASS[l]}`}>{h.levels[l]} {l}</span>
                      ))}
                    </span>
                  </div>
                  <a className="btn" href={api.rtmExportUrl(h.id)} download title={`Download ${h.file_name} again`}>⬇</a>
                </li>
              ))}
            </ul>
          )}
      </aside>
    </div>
  );
}
