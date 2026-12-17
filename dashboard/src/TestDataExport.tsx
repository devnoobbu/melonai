import { useEffect, useState } from 'react';
import { api, TestDataPlan, TestDataRow } from './api';
import { usePersisted } from './usePersisted';

/**
 * Export results → Test Data: the team's Test Data Document (newest one in AI Terminal → Project knowledge) filled from the
 * Test data tab. One row per item (passwords are never exported); Responsibility, Period Needed, Resetting Needs and
 * Archive or Dispose are defaults per category that can be edited here before the download.
 */
const day = (iso: string) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '');
const FIELDS: [keyof TestDataRow, string][] = [['responsibility', 'Responsibility'], ['period', 'Period needed'], ['reset', 'Resetting needs'], ['archive', 'Archive or dispose']];

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export default function TestDataExport({ onClose }: { onClose: () => void }) {
  const [picked, setPicked] = usePersisted<string[]>('testdata.categories', []);
  const [info, setInfo] = usePersisted('testdata.info', { projectName: '', projectDescription: '', preparedBy: '', reviewedBy: '' });
  const [plan, setPlan] = useState<TestDataPlan | null>(null);
  const [rows, setRows] = useState<TestDataRow[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [building, setBuilding] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [edited, setEdited] = useState(false);

  const key = picked.join('|');
  useEffect(() => {
    let live = true;
    setErr(null);
    api.testDataPlan(picked).then((p) => { if (!live) return; setPlan(p); setRows(p.rows); setEdited(false); }).catch((e) => live && setErr(e.message));
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (c: string) => setPicked(picked.includes(c) ? picked.filter((p) => p !== c) : [...picked, c]);
  const edit = (i: number, patch: Partial<TestDataRow>) => { setEdited(true); setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r))); };
  const defaultName = `${info.projectName.trim() || 'Melon QA'} Test Data ${new Date().toISOString().slice(0, 10)}`;

  const generate = async () => {
    setBuilding(true); setErr(null);
    try {
      const out = await api.testDataExport({ categories: picked, name, rows, info });
      save(out.blob, out.name);
      setNote(`Downloaded ${out.name}`);
    } catch (e) { setErr((e as Error).message); }
    finally { setBuilding(false); }
  };

  return (
    <div className="overlay" onClick={() => !building && onClose()}>
      <aside className="drawer export-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h3>Test Data</h3><button className="icon" onClick={onClose}>✕</button></div>
        <p className="muted small">The Test Data Document filled from the Test data tab: one row per item (accounts, environments, input formats, sample values). Passwords are never exported.</p>
        {err && <div className="error-bar">{err}</div>}

        {plan && <>
          <h4>Template</h4>
          <p className="small"><b>{plan.template.name}</b> <span className="muted">· uploaded {day(plan.template.uploadedAt)} · newest in AI Terminal → Project knowledge</span></p>

          <h4>Categories</h4>
          <div className="export-groups">
            {plan.categories.map((c) => (
              <label key={c.name} className={'chip' + (picked.includes(c.name) ? ' on' : '')}>
                <input type="checkbox" checked={picked.includes(c.name)} onChange={() => toggle(c.name)} disabled={building} /> {c.name} <span className="chip-count">{c.count}</span>
              </label>
            ))}
            {picked.length > 0 && <button className="btn" onClick={() => setPicked([])} disabled={building}>Clear (all categories)</button>}
          </div>
        </>}

        <h4>Project information</h4>
        <div className="report-grid">
          <label><span className="field-label">Project name</span><input value={info.projectName} onChange={(e) => setInfo({ ...info, projectName: e.target.value })} disabled={building} /></label>
          <label><span className="field-label">Project description</span><input value={info.projectDescription} onChange={(e) => setInfo({ ...info, projectDescription: e.target.value })} disabled={building} /></label>
          <label><span className="field-label">Prepared by</span><input value={info.preparedBy} onChange={(e) => setInfo({ ...info, preparedBy: e.target.value })} disabled={building} /></label>
          <label><span className="field-label">Reviewed by</span><input value={info.reviewedBy} onChange={(e) => setInfo({ ...info, reviewedBy: e.target.value })} disabled={building} /></label>
        </div>

        <div className="report-head"><h4>Rows ({rows.length})</h4>
          {edited && <button className="btn" onClick={() => { if (plan) { setRows(plan.rows); setEdited(false); } }} disabled={building}>Reset to defaults</button>}
        </div>
        {!rows.length && <p className="note">The Test data tab has nothing in {picked.length ? 'these categories' : 'it'} yet: the document is exported with empty rows.</p>}
        {rows.map((r, i) => (
          <div key={i} className="report-bn">
            <div className="report-bn-head"><b className="small">{r.id}</b>
              <button className="icon" title="Remove this row" onClick={() => { setEdited(true); setRows(rows.filter((_, j) => j !== i)); }} disabled={building}>✕</button></div>
            <label><span className="field-label">Description</span><textarea rows={2} value={r.description} onChange={(e) => edit(i, { description: e.target.value })} disabled={building} /></label>
            <div className="report-grid">
              {FIELDS.map(([f, label]) => (
                <label key={f}><span className="field-label">{label}</span><input value={r[f]} onChange={(e) => edit(i, { [f]: e.target.value })} disabled={building} /></label>
              ))}
            </div>
          </div>
        ))}

        <h4>File name</h4>
        <input className="export-name" type="text" name="testdata-file-name" autoComplete="off" spellCheck={false}
          data-lpignore="true" data-1p-ignore="true" data-form-type="other" value={name} onChange={(e) => setName(e.target.value)} placeholder={defaultName} disabled={building} />
        <p className="muted small">Leave empty for the default: <b>{defaultName}.xlsx</b></p>

        <div className="editor-btns">
          <button className="btn primary" disabled={building || !plan} onClick={generate}>
            {building ? <><span className="ts-spin" /> Building…</> : '⬇ Download Test Data'}
          </button>
          <button className="btn" onClick={onClose} disabled={building}>Close</button>
        </div>
        {note && <div className="rtm-result small"><p>{note}</p></div>}
      </aside>
    </div>
  );
}
