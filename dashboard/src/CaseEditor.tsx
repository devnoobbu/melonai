import { useMemo, useState } from 'react';
import { api, CaseFields, CASE_FIELD_LABELS } from './api';

// One-line inputs; the rest are multi-line text areas sized to their content.
const SHORT = new Set(['module', 'feature', 'name', 'priority', 'requirement_ids', 'defect_ids']);
const PRIORITIES = ['High', 'Medium', 'Low'];

/** Edit an existing test case (initial has an id) or write a new one. Saves to the dashboard; the change is logged in the case history. */
export default function CaseEditor({ id, initial, modules, onSaved, onCancel }: {
  id?: string; initial: CaseFields; modules: string[]; onSaved: (id: string) => void | Promise<void>; onCancel: () => void;
}) {
  const [f, setF] = useState<CaseFields>(initial);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const changed = useMemo(() => (Object.keys(CASE_FIELD_LABELS) as (keyof CaseFields)[]).filter((k) => (f[k] ?? '') !== (initial[k] ?? '')), [f, initial]);
  const valid = !!f.name.trim() && !!f.module.trim();

  const save = async () => {
    setBusy(true); setErr(null);
    try {
      const fields = Object.fromEntries(changed.map((k) => [k, f[k]]));
      if (id) await api.updateCase(id, fields, reason);
      await onSaved(id ?? (await api.createCase(f, reason)).id);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="case-editor">
      {(Object.keys(CASE_FIELD_LABELS) as (keyof CaseFields)[]).map((k) => (
        <label key={k} className={'field' + (changed.includes(k) ? ' changed' : '')}>
          <div className="field-label">{CASE_FIELD_LABELS[k]}{(k === 'name' || k === 'module') && ' *'}</div>
          {k === 'priority' ? (
            <select value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value })}>
              {[...new Set([...PRIORITIES, f.priority].filter(Boolean))].map((p) => <option key={p}>{p}</option>)}
            </select>
          ) : SHORT.has(k) ? (
            <input value={f[k]} list={k === 'module' ? 'case-modules' : undefined} onChange={(e) => setF({ ...f, [k]: e.target.value })} />
          ) : (
            <textarea rows={Math.min(12, Math.max(2, f[k].split('\n').length + 1))} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} />
          )}
        </label>
      ))}
      <datalist id="case-modules">{modules.map((m) => <option key={m} value={m} />)}</datalist>

      <label className="field">
        <div className="field-label">Reason for the change (kept in the case history)</div>
        <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={id ? 'e.g. Steps aligned with the automation: the Add button is now "New Item"' : 'e.g. New coverage for PROJ-61'} />
      </label>
      {err && <div className="error-bar">{err}</div>}
      <div className="editor-btns">
        <button className="btn primary" disabled={busy || !valid || (!!id && !changed.length)} onClick={save}>
          {busy ? 'Saving…' : id ? `Save changes${changed.length ? ` (${changed.length})` : ''}` : 'Add test case'}
        </button>
        <button className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
