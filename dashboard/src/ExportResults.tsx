import { useEffect, useState } from 'react';
import { api, CaseExport, CaseGroup, joinNames, TestCase } from './api';
import { at } from './TestReportHistory';
import { usePersisted } from './usePersisted';
import TestScenarios from './TestScenarios';
import RtmDialog from './RtmDialog';
import TestReport from './TestReport';
import TestDataExport from './TestDataExport';
import DefectTrackerExport from './DefectTrackerExport';

/**
 * "Export results" button. Hovering it shows six options: Test Case (below), Test Scenario (TestScenarios.tsx),
 * RTM (RtmDialog.tsx), Test Report (TestReport.tsx), Test Data (TestDataExport.tsx) and Defect Tracker (DefectTrackerExport.tsx).
 * Test Case: pick the group(s) to export (none = every test case) and, optionally, the file name.
 * Left empty, the name is "<groups> Test Case" (e.g. "Sprint 1 and Sprint 2 Test Case").
 * Every Test Case export is kept as it was generated; "Previous exports" in the drawer downloads one again.
 */
const STATUS_ORDER = ['Passed', 'Failed', 'Blocked', 'Not Started'];
const STATUS_CLASS: Record<string, string> = { Passed: 's-passed', Failed: 's-failed', Blocked: 's-blocked', 'Not Started': '' };
export default function ExportResults({ groups, cases }: { groups: CaseGroup[]; cases: TestCase[] }) {
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState(false);
  const [scenarios, setScenarios] = useState(false);
  const [rtm, setRtm] = useState(false);
  const [report, setReport] = useState(false);
  const [testData, setTestData] = useState(false);
  const [defects, setDefects] = useState(false);
  const [picked, setPicked] = usePersisted<number[]>('export.groups', []);
  const [name, setName] = useState('');
  const [history, setHistory] = useState<CaseExport[] | null>(null);
  const [historyErr, setHistoryErr] = useState('');
  useEffect(() => {
    if (!open) return;
    setHistoryErr('');
    api.caseExports().then(setHistory).catch((e) => setHistoryErr(e.message));
  }, [open]);

  const chosen = groups.filter((g) => picked.includes(g.id)); // drops groups deleted since
  const ids = chosen.map((g) => g.id);
  const count = ids.length ? cases.filter((c) => c.group_ids.some((g) => ids.includes(g))).length : cases.length;
  const defaultName = ids.length ? `${joinNames(chosen.map((g) => g.name))} Test Case ${new Date().toISOString().slice(0, 10)}` : `Melon QA Test Cases - Results ${new Date().toISOString().slice(0, 10)}`;
  const toggle = (id: number) => setPicked(picked.includes(id) ? picked.filter((p) => p !== id) : [...picked, id]);

  return (
    <>
      <div className={'export-menu' + (menu ? ' open' : '')} onMouseEnter={() => setMenu(true)} onMouseLeave={() => setMenu(false)}
        onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setMenu(false); }}>
        <button className="btn" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>⬇ Export results</button>
        <div className="export-pop" role="menu">
          <button role="menuitem" onClick={() => { setMenu(false); setOpen(true); }}>
            <b>Test Case</b><span>The test case sheet with the latest results</span>
          </button>
          <button role="menuitem" onClick={() => { setMenu(false); setScenarios(true); }}>
            <b>Test Scenario</b><span>Generate scenarios from the groups' user stories</span>
          </button>
          <button role="menuitem" onClick={() => { setMenu(false); setRtm(true); }}>
            <b>RTM</b><span>The traceability matrix with the QA columns filled</span>
          </button>
          <button role="menuitem" onClick={() => { setMenu(false); setReport(true); }}>
            <b>Test Report</b><span>The daily test report with its fields filled</span>
          </button>
          <button role="menuitem" onClick={() => { setMenu(false); setTestData(true); }}>
            <b>Test Data</b><span>The test data document filled from the Test data tab</span>
          </button>
          <button role="menuitem" onClick={() => { setMenu(false); setDefects(true); }}>
            <b>Defect Tracker</b><span>The Jira bug tickets per sprint, cancelled ones left out</span>
          </button>
        </div>
      </div>
      {scenarios && <TestScenarios groups={groups} onClose={() => setScenarios(false)} />}
      {rtm && <RtmDialog onClose={() => setRtm(false)} />}
      {report && <TestReport groups={groups} onClose={() => setReport(false)} />}
      {testData && <TestDataExport onClose={() => setTestData(false)} />}
      {defects && <DefectTrackerExport onClose={() => setDefects(false)} />}
      {open && (
        <div className="overlay" onClick={() => setOpen(false)}>
          <aside className="drawer export-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="panel-head"><h3>Export results</h3><button className="icon" onClick={() => setOpen(false)}>✕</button></div>
            <p className="muted small">The test case sheet with the latest result of each case. Pick one or more groups, or none to export every test case.</p>

            <h4>Groups</h4>
            {!groups.length
              ? <p className="note">No groups yet. Create them with 🏷 Groups in the Test cases tab.</p>
              : (
                <div className="export-groups">
                  {groups.map((g) => (
                    <label key={g.id} className={'chip' + (ids.includes(g.id) ? ' on' : '')}>
                      <input type="checkbox" checked={ids.includes(g.id)} onChange={() => toggle(g.id)} /> {g.name} <span className="chip-count">{g.count}</span>
                    </label>
                  ))}
                  {ids.length > 0 && <button className="btn" onClick={() => setPicked([])}>Clear (all test cases)</button>}
                </div>
              )}

            <h4>File name</h4>
            {/* not a login field: keep the browser's / password manager's saved emails out of it */}
            <input className="export-name" type="text" name="export-file-name" autoComplete="off" spellCheck={false}
              data-lpignore="true" data-1p-ignore="true" data-form-type="other" value={name} onChange={(e) => setName(e.target.value)} placeholder={defaultName} />
            <p className="muted small">Leave empty for the default: <b>{defaultName}.xlsx</b></p>

            <div className="editor-btns">
              <a className={'btn primary' + (count ? '' : ' disabled')} href={count ? api.exportUrl(ids, name) : undefined} download onClick={() => count && setOpen(false)}>
                ⬇ Download {count} test case{count === 1 ? '' : 's'}
              </a>
              <button className="btn" onClick={() => setOpen(false)}>Cancel</button>
            </div>

            <h4>Previous exports</h4>
            <p className="muted small">Each file as it was downloaded, with the results of that moment.</p>
            {historyErr ? <p className="note">{historyErr}</p>
              : !history ? <p className="muted small">Loading…</p>
              : !history.length ? <p className="muted small">No exports yet. Every Test Case file you download is kept here.</p>
              : (
                <ul className="export-history">
                  {history.map((h) => (
                    <li key={h.id}>
                      <div className="export-history-main">
                        <b title={h.file_name}>{h.file_name}</b>
                        <span className="muted small">{at(h.created_at)} · {h.group_names || 'All test cases'} · {h.cases} case{h.cases === 1 ? '' : 's'}</span>
                        <span className="export-history-counts">
                          {STATUS_ORDER.filter((s) => h.counts[s]).map((s) => (
                            <span key={s} className={`badge ${STATUS_CLASS[s]}`}>{h.counts[s]} {s}</span>
                          ))}
                        </span>
                      </div>
                      <a className="btn" href={api.caseExportUrl(h.id)} download title={`Download ${h.file_name} again`}>⬇</a>
                    </li>
                  ))}
                </ul>
              )}
          </aside>
        </div>
      )}
    </>
  );
}
