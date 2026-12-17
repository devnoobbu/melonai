import { useEffect, useState } from 'react';
import { api, TestCase } from './api';
import { usePersisted } from './usePersisted';
import { AiAssist } from './Ai';

const RESULTS = ['Passed', 'Failed', 'Blocked'];
const badge = (s: string) => <span className={'badge s-' + s.toLowerCase()}>{s}</span>;

// What the case comment currently says: the tester's comment, else the reason the automation gave.
const currentComment = (c: TestCase) => c.last_comment ?? (c.last_status === 'Blocked' ? c.last_error ?? '' : '');

function BlockedRow({ c, onOpen, onSaved }: { c: TestCase; onOpen: () => void; onSaved: (id: string) => Promise<void> }) {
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
        <AiAssist id={c.id} onApply={(t, st) => { setText(t); if (st) setValue(st); }} />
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

export default function BlockedPage({ cases, onOpenCase, onChanged }: { cases: TestCase[]; onOpenCase: (c: TestCase) => void; onChanged: () => void | Promise<void> }) {
  const [moduleF, setModuleF] = usePersisted('blocked.module', '');
  const [checkF, setCheckF] = usePersisted('blocked.checked', '');
  const [q, setQ] = usePersisted('blocked.q', '');
  // A case stays listed after you change it (e.g. to Passed) so you can see what you did; it drops off on the next page load.
  const [touched, setTouched] = useState<Set<string>>(new Set());

  const rows = cases.filter((c) => c.last_status === 'Blocked' || touched.has(c.id));
  const needle = q.trim().toLowerCase();
  const shown = rows.filter((c) => (!moduleF || c.module === moduleF) && (!checkF || (checkF === 'checked') === !!c.reviewed)
    && (!needle || `${c.id} ${c.name} ${c.feature} ${currentComment(c)}`.toLowerCase().includes(needle)));
  const checked = rows.filter((c) => c.reviewed).length;

  return (
    <>
      <div className="filters">
        <input placeholder="Search by ID, name or comment…" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={moduleF} onChange={(e) => setModuleF(e.target.value)}>
          <option value="">All modules</option>
          {[...new Set(rows.map((c) => c.module))].sort().map((m) => <option key={m}>{m}</option>)}
        </select>
        <select value={checkF} onChange={(e) => setCheckF(e.target.value)}>
          <option value="">Checked &amp; not checked</option>
          <option value="unchecked">Not checked yet</option>
          <option value="checked">Checked</option>
        </select>
        <span className="muted">{checked} of {rows.length} checked · {shown.length} shown</span>
      </div>
      {!shown.length && <p className="empty">No blocked test cases.</p>}
      <div className="bug-list">
        {shown.map((c) => (
          <BlockedRow key={c.id} c={c} onOpen={() => onOpenCase(c)}
            onSaved={async (id) => { setTouched((t) => new Set(t).add(id)); await onChanged(); }} />
        ))}
      </div>
    </>
  );
}
