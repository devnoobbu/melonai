import { useRef, useState } from 'react';
import { api, ImportPreview, ImportRejected } from './api';

type State =
  | { step: 'checking' | 'importing'; file: File }
  | { step: 'preview'; file: File; preview: ImportPreview }
  | { step: 'rejected'; file: File; problems: string[] }
  | { step: 'done'; preview: ImportPreview };

/**
 * "Import test cases" button: upload a workbook in the team's layout (sheet "Test Case"). The file is checked first
 * (nothing is written), the preview shows what will be added / skipped, and only "Add" writes. Add-only: existing cases are never changed.
 */
export default function ImportCases({ onImported }: { onImported: () => void | Promise<void> }) {
  const input = useRef<HTMLInputElement>(null);
  const [s, setS] = useState<State | null>(null);

  const fail = (file: File, e: unknown) =>
    setS({ step: 'rejected', file, problems: e instanceof ImportRejected ? e.problems : [(e as Error).message] });

  const check = async (file: File) => {
    setS({ step: 'checking', file });
    try { setS({ step: 'preview', file, preview: await api.importFile(file, true) }); } catch (e) { fail(file, e); }
  };
  const commit = async (file: File) => {
    setS({ step: 'importing', file });
    try {
      const preview = await api.importFile(file, false);
      setS({ step: 'done', preview });
      await onImported();
    } catch (e) { fail(file, e); }
  };
  const close = () => { if (s?.step !== 'importing') setS(null); };

  return (
    <>
      <button className="btn" onClick={() => input.current?.click()} title="Add new test cases from a workbook in the same layout as the test case sheet">⬆ Import test cases</button>
      <input ref={input} type="file" accept=".xlsx" hidden
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) check(f); }} />

      {s && (
        <div className="overlay" onClick={close}>
          <aside className="drawer import-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="panel-head"><h3>Import test cases</h3><button className="icon" onClick={close}>✕</button></div>
            <p className="muted small mono">{'file' in s ? s.file.name : s.preview.fileName}</p>

            {s.step === 'checking' && <p className="muted">Checking the file…</p>}
            {s.step === 'importing' && <p className="muted">Adding test cases…</p>}

            {s.step === 'rejected' && (
              <>
                <div className="error-bar">Upload cancelled: the file is not in the test case sheet format. Nothing was imported.</div>
                <ul className="import-problems">{s.problems.map((p, i) => <li key={i}>{p}</li>)}</ul>
                <p className="muted small">Expected: a <b>Test Case</b> sheet with the same header row as the team's workbook (Test Case ID, Module, Feature/Sub-Module, Test Case name, …, Notes/Comments) and one test case per row.</p>
                <div className="editor-btns">
                  <button className="btn" onClick={() => input.current?.click()}>Choose another file</button>
                  <button className="btn" onClick={close}>Close</button>
                </div>
              </>
            )}

            {s.step === 'preview' && (
              <>
                <p>{s.preview.added.length
                  ? <><b>{s.preview.added.length}</b> new test case(s) will be added.</>
                  : 'No new test cases: every ID in this file is already in the dashboard.'}
                  {s.preview.skipped.length > 0 && <> <b>{s.preview.skipped.length}</b> will be skipped (existing cases are never changed).</>}</p>
                <ImportList title="Will be added" rows={s.preview.added.map((a) => [a.id, a.name, a.module])} />
                <ImportList title="Skipped" rows={s.preview.skipped.map((a) => [a.id, a.name, a.reason])} />
                <div className="editor-btns">
                  <button className="btn primary" disabled={!s.preview.added.length} onClick={() => commit(s.file)}>Add {s.preview.added.length} test case(s)</button>
                  <button className="btn" onClick={close}>Cancel</button>
                </div>
              </>
            )}

            {s.step === 'done' && (
              <>
                <p className="note">✔ Added {s.preview.added.length} test case(s){s.preview.skipped.length ? `, skipped ${s.preview.skipped.length}` : ''}. Each one has an "Imported from" entry in its history.</p>
                <ImportList title="Added" rows={s.preview.added.map((a) => [a.id, a.name, a.module])} />
                <div className="editor-btns"><button className="btn" onClick={close}>Close</button></div>
              </>
            )}
          </aside>
        </div>
      )}
    </>
  );
}

function ImportList({ title, rows }: { title: string; rows: string[][] }) {
  if (!rows.length) return null;
  return (
    <>
      <h4>{title} ({rows.length})</h4>
      <div className="table-wrap import-list">
        <table><tbody>
          {rows.map(([id, name, extra]) => (
            <tr key={id}><td className="mono">{id}</td><td>{name}<div className="muted small">{extra}</div></td></tr>
          ))}
        </tbody></table>
      </div>
    </>
  );
}
