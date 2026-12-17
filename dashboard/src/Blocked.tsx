import { useEffect, useState } from 'react';
import { api, TestCase } from './api';

const RESULTS = ['Passed', 'Failed', 'Blocked'];
const badge = (s: string) => <span className={'badge s-' + s.toLowerCase()}>{s}</span>;

// What the case comment currently says: the tester's comment, else the reason the automation gave.
export const currentComment = (c: TestCase) => c.last_comment ?? (c.last_status === 'Blocked' ? c.last_error ?? '' : '');

export function BlockedRow({ c, onOpen, onSaved }: { c: TestCase; onOpen: () => void; onSaved: (id: string) => Promise<void> }) {
  const status = c.last_status ?? 'Blocked';
  const comment = currentComment(c);
  const [value, setValue] = useState(status);
  const [text, setText] = useState(comment);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setValue(status); setText(comment); }, [c.id, c.last_run_id, status, comment]);
  const dirty = value !== status || text.trim() !== comment.trim();

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setErr(null);
    try { await fn(); await onSaved(c.id); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  // Saving also ticks the case as checked (done by the server), and the status/comment show up on the test case itself.
  const save = () => run(() => api.setResult(c.id, value, text));

  return (
    <article className="bug blocked-card">
      <label className="filed-check" title="A simple guide for you: tick it once you have looked at this case. Saving a change ticks it automatically.">
        <input type="checkbox" checked={!!c.reviewed} disabled={busy} onChange={(e) => run(() => api.setReviewed(c.id, e.target.checked))} />
        {c.reviewed ? 'Checked' : 'Not checked yet'}
      </label>
      <div className="muted small"><span className="mono">{c.id}</span> · {c.module} › {c.feature} · <span className={'badge s-' + status.toLowerCase()}>{status}</span></div>
      <div className="bug-field-head">
        <h2 className="bug-title" onClick={onOpen} title="Open test case">{c.name}</h2>
      </div>
      <div className="bug-field">
        <div className="bug-field-head">
          <span className="field-label">Test case result &amp; comment</span>
          <select value={value} onChange={(e) => setValue(e.target.value)} disabled={busy}>
            {RESULTS.map((s) => <option key={s}>{s}</option>)}
          </select>
        </div>
        <textarea rows={4} value={text} onChange={(e) => setText(e.target.value)} disabled={busy} placeholder="Comment (shown on the test case)…" />
        <div className="bug-btns">
          <button className="btn small-btn primary" disabled={busy || !dirty} onClick={save}>Save</button>
          <button className="btn small-btn" onClick={onOpen}>Open test case</button>
          {dirty && <span className="muted small">unsaved changes</span>}
          {err && <span className="small" style={{ color: 'var(--fail)' }}>{err}</span>}
        </div>
      </div>
    </article>
  );
}
