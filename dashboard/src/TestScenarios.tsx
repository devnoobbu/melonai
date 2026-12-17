import { useEffect, useState } from 'react';
import { api, CaseGroup, joinNames, Scenario, ScenarioSet, ScenarioSetSummary } from './api';
import { usePersisted } from './usePersisted';
import { ai, ServiceDown } from './terminal/client';
import { confirmDialog } from './Dialog';

/**
 * Export results → Test Scenario: pick group(s), Generate (from the user stories of their cases), review / edit the lines,
 * then export the team's Test Scenario workbook. Every generated set is kept in the TS Archive (right, collapsible).
 * With "Written by Claude Code" on, a background Claude Code run (kept read-only in Melon Chat → History) writes the
 * scenarios; off, the plain draft is made (one scenario per acceptance criterion).
 */
const CLAUDE_TIMEOUT_MS = 10 * 60_000; // a whole sprint can be 150+ scenarios
const POLL_MS = 2000;

/** Runs the prompt in the Melon Chat and waits for Claude's reply. Throws with a readable reason. */
async function claudeScenarios(groupIds: number[], onRun: (id: string) => void): Promise<{ id: string; text: string }> {
  const p = await api.scenarioPrompt(groupIds);
  const { id } = await ai.autoRun({
    kind: 'test-scenario', label: 'Test Scenario', title: `Test scenarios – ${p.stories.join(', ')}`.slice(0, 120),
    system: p.system, prompt: p.text,
  });
  onRun(id);
  const until = Date.now() + CLAUDE_TIMEOUT_MS;
  for (;;) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    const s = await ai.autoRunState(id);
    if (s.done) {
      if (!s.ok) throw Object.assign(new Error(`Claude Code: ${s.error ?? 'no answer'}`), { runId: id });
      return { id, text: s.text };
    }
    if (Date.now() > until) {
      await ai.stop(id).catch(() => {});
      throw Object.assign(new Error(`Claude Code gave no answer within ${CLAUDE_TIMEOUT_MS / 60_000} minutes. Try again.`), { runId: id });
    }
  }
}
const PRIORITIES = ['High', 'Medium', 'Low'];
const COLS: { key: keyof Scenario; label: string; wide?: boolean }[] = [
  { key: 'id', label: 'Scenario ID' }, { key: 'title', label: 'Scenario Title', wide: true }, { key: 'description', label: 'Description', wide: true },
  { key: 'requirement', label: 'Related Requirement(s)' }, { key: 'priority', label: 'Priority' }, { key: 'preconditions', label: 'Preconditions', wide: true },
  { key: 'expected', label: 'Expected Outcome', wide: true },
];
const HEAD: { key: 'project_name' | 'project_description' | 'doc_date' | 'created_by' | 'reviewed_by'; label: string; type?: string }[] = [
  { key: 'project_name', label: 'Project name' }, { key: 'project_description', label: 'Project description' },
  { key: 'doc_date', label: 'Date', type: 'date' }, { key: 'created_by', label: 'Created by' }, { key: 'reviewed_by', label: 'Reviewed by' },
];
const blank = (n: number): Scenario => ({ id: `TS-${String(n).padStart(3, '0')}`, title: '', description: '', requirement: '', priority: 'Medium', preconditions: '', expected: '' });
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

function download(url: string) {
  const a = document.createElement('a');
  a.href = url; a.download = '';
  document.body.appendChild(a); a.click(); a.remove();
}

export default function TestScenarios({ groups, onClose }: { groups: CaseGroup[]; onClose: () => void }) {
  const [archive, setArchive] = useState<ScenarioSetSummary[] | null>(null);
  const [showArchive, setShowArchive] = usePersisted('ts.archive', true);
  const [picked, setPicked] = usePersisted<number[]>('ts.groups', []);
  const [name, setName] = useState('');
  const [set, setSet] = useState<ScenarioSet | null>(null); // the open set, with unsaved edits
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [useClaude, setUseClaude] = usePersisted('ts.claude', true);
  const [runId, setRunId] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (busy !== 'generate') return;
    const start = Date.now();
    setElapsed(0);
    const t = setInterval(() => setElapsed(Math.round((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(t);
  }, [busy]);

  const loadArchive = () => api.scenarioSets().then(setArchive).catch((e) => setErr(e.message));
  useEffect(() => { loadArchive(); }, []);

  const chosen = groups.filter((g) => picked.includes(g.id));
  const ids = chosen.map((g) => g.id);
  const defaultName = ids.length ? `${joinNames(chosen.map((g) => g.name))} Test Scenario ${new Date().toISOString().slice(0, 10)}` : 'Pick a group first';
  const toggle = (id: number) => setPicked(picked.includes(id) ? picked.filter((p) => p !== id) : [...picked, id]);

  const leave = async () => !dirty || confirmDialog({ title: 'Discard the unsaved changes to this test scenario?', confirmLabel: 'Discard', danger: true });
  const close = async () => { if (await leave()) onClose(); };
  const work = async (label: string, fn: () => Promise<void>) => {
    setBusy(label); setErr(null); setMsg(null);
    try { await fn(); } catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  };

  const open = async (id: number) => { if ((set?.id !== id) && await leave()) work('open', async () => { setSet(await api.scenarioSet(id)); setDirty(false); }); };
  const startNew = async () => { if (await leave()) { setSet(null); setDirty(false); setErr(null); setMsg(null); } };
  const generate = () => work('generate', async () => {
    setRunId(null);
    let wording = '', run: string | null = null;
    if (useClaude) {
      try {
        const r = await claudeScenarios(ids, setRunId);
        wording = r.text; run = r.id;
      } catch (e) {
        throw e instanceof ServiceDown ? new Error('The Melon Chat service is not running, so Claude Code cannot write the scenarios. Start it, or untick "Written by Claude Code" for the plain draft.') : e;
      }
    }
    let s: ScenarioSet;
    try { s = await api.generateScenarios(ids, name, wording); } catch (e) {
      if (run) await ai.autoRunNote(run, { level: 'warning', title: 'Not applied', body: (e as Error).message }).catch(() => {});
      throw e;
    }
    setSet(s); setDirty(false); setName('');
    setMsg(`Generated ${s.rows.length} scenario${s.rows.length === 1 ? '' : 's'} (${s.source}) and saved to the TS Archive. Review them, then export.`);
    if (run) await ai.autoRunNote(run, { level: 'success', title: `Saved as ${s.name}`, body: `${s.rows.length} scenarios · ${s.source}` }).catch(() => {});
    await loadArchive();
  });
  const save = async () => {
    if (!set) return;
    const s = await api.saveScenarioSet(set.id, { name: set.name, project_name: set.project_name, project_description: set.project_description, doc_date: set.doc_date, created_by: set.created_by, reviewed_by: set.reviewed_by, rows: set.rows });
    setSet(s); setDirty(false);
    await loadArchive();
  };
  const exportSet = () => work('export', async () => { if (dirty) await save(); download(api.scenarioExportUrl(set!.id)); });
  const remove = async (s: ScenarioSetSummary) => {
    if (!(await confirmDialog({ title: `Delete "${s.name}" from the TS Archive?`, message: `Its ${s.count} scenario${s.count === 1 ? '' : 's'} are removed. This cannot be undone.`, confirmLabel: 'Delete', danger: true }))) return;
    work('delete', async () => {
      await api.deleteScenarioSet(s.id);
      if (set?.id === s.id) { setSet(null); setDirty(false); }
      await loadArchive();
    });
  };

  const edit = (patch: Partial<ScenarioSet>) => { setSet((s) => (s ? { ...s, ...patch } : s)); setDirty(true); };
  const editRow = (i: number, patch: Partial<Scenario>) => edit({ rows: set!.rows.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const dropRow = (i: number) => edit({ rows: set!.rows.filter((_, j) => j !== i) });
  const addRow = () => edit({ rows: [...set!.rows, blank(set!.rows.length + 1)] });

  return (
    <div className="overlay ts-overlay" onClick={close}>
      <div className="ts-modal" role="dialog" aria-label="Test scenarios" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head ts-top">
          <h3>Test scenarios</h3>
          <div className="ts-top-btns">
            {set && <button className="btn" onClick={startNew}>＋ New</button>}
            <button className={'btn' + (showArchive ? ' on' : '')} onClick={() => setShowArchive(!showArchive)} title={showArchive ? 'Hide the TS Archive' : 'Show the TS Archive'}>
              🗂 TS Archive{archive ? ` (${archive.length})` : ''}
            </button>
            <button className="icon" onClick={close}>✕</button>
          </div>
        </div>
        {err && <div className="error-bar">{err}</div>}

        <div className={'ts-body' + (showArchive ? '' : ' no-archive')}>
          <main className="ts-main">
            {!set ? (
              <div className="ts-new">
                <p className="muted small">High-level descriptions of the functionality to test, written from the user stories of the chosen groups (each story's code is the Requirement ID). Nothing is generated until you press Generate.</p>
                <h4>Groups</h4>
                {!groups.length
                  ? <p className="note">No groups yet. Create them with 🏷 Groups in the Test cases tab.</p>
                  : (
                    <div className="export-groups">
                      {groups.map((g) => (
                        <label key={g.id} className={'chip' + (ids.includes(g.id) ? ' on' : '')}>
                          <input type="checkbox" checked={ids.includes(g.id)} onChange={() => toggle(g.id)} disabled={!!busy} /> {g.name} <span className="chip-count">{g.count}</span>
                        </label>
                      ))}
                    </div>
                  )}
                <h4>Test scenario file name</h4>
                <input className="export-name" type="text" name="scenario-file-name" autoComplete="off" spellCheck={false}
                  data-lpignore="true" data-1p-ignore="true" data-form-type="other" value={name} onChange={(e) => setName(e.target.value)} placeholder={defaultName} disabled={!!busy} />
                {ids.length > 0 && <p className="muted small">Leave empty for the default: <b>{defaultName}.xlsx</b></p>}
                <label className="rtm-check">
                  <input type="checkbox" checked={useClaude} onChange={(e) => setUseClaude(e.target.checked)} disabled={!!busy} />
                  <span><b>Written by Claude Code</b><br />
                    <span className="muted small">Claude writes the scenarios from each user story. Runs in the background (a few minutes for a whole sprint) and is kept read-only in Melon Chat → History. Off: a plain draft, one scenario per acceptance criterion.</span></span>
                </label>
                <div className="editor-btns">
                  <button className="btn primary" disabled={!ids.length || !!busy} onClick={generate}>
                    {busy === 'generate' ? <><span className="ts-spin" /> {useClaude ? `Claude is writing the scenarios… ${elapsed}s` : 'Generating…'}</> : '✨ Generate test scenarios'}
                  </button>
                </div>
                {busy === 'generate' && useClaude && <p className="muted small">Running in the background{runId ? ' as an Auto chat in Melon Chat → History' : ''}. Keep this panel open until the scenarios appear.</p>}
              </div>
            ) : (
              <>
                <div className="ts-head-grid">
                  <label className="ts-field ts-name"><span className="field-label">File name</span>
                    <input value={set.name} onChange={(e) => edit({ name: e.target.value })} autoComplete="off" spellCheck={false} data-lpignore="true" data-1p-ignore="true" data-form-type="other" />
                  </label>
                  {HEAD.map((h) => (
                    <label key={h.key} className={'ts-field' + (h.key === 'project_description' ? ' ts-wide' : '')}><span className="field-label">{h.label}</span>
                      <input type={h.type ?? 'text'} value={set[h.key]} onChange={(e) => edit({ [h.key]: e.target.value })} autoComplete="off" data-lpignore="true" data-1p-ignore="true" data-form-type="other" />
                    </label>
                  ))}
                </div>
                <p className="muted small">Groups: <b>{set.group_names || '—'}</b> · {set.source} · generated {day(set.created_at)}{dirty ? ' · ' : ''}{dirty && <b className="ts-dirty">unsaved changes</b>}</p>
                {msg && <p className="small ts-msg">{msg}</p>}

                <div className="ts-table-wrap">
                  <table className="ts-table">
                    <thead><tr>{COLS.map((c) => <th key={c.key} className={c.wide ? 'wide' : ''}>{c.label}</th>)}<th aria-label="Delete" /></tr></thead>
                    <tbody>
                      {set.rows.map((r, i) => (
                        <tr key={i}>
                          {COLS.map((c) => (
                            <td key={c.key} className={c.wide ? 'wide' : ''}>
                              {c.key === 'priority'
                                ? <select value={r.priority} onChange={(e) => editRow(i, { priority: e.target.value })}>{[...new Set([...PRIORITIES, r.priority])].filter(Boolean).map((p) => <option key={p}>{p}</option>)}</select>
                                : c.wide ? <textarea rows={4} value={r[c.key]} onChange={(e) => editRow(i, { [c.key]: e.target.value })} />
                                  : <input value={r[c.key]} onChange={(e) => editRow(i, { [c.key]: e.target.value })} />}
                            </td>
                          ))}
                          <td><button className="icon ts-del" title="Delete this line" onClick={() => dropRow(i)}>✕</button></td>
                        </tr>
                      ))}
                      {!set.rows.length && <tr><td colSpan={COLS.length + 1} className="empty">No scenarios. Add one below.</td></tr>}
                    </tbody>
                  </table>
                </div>
                <div className="editor-btns ts-actions">
                  <button className="btn" onClick={addRow} disabled={!!busy}>＋ Add scenario</button>
                  <span className="ts-gap" />
                  <button className="btn" disabled={!dirty || !!busy} onClick={() => work('save', save)}>{busy === 'save' ? 'Saving…' : 'Save changes'}</button>
                  <button className="btn primary" disabled={!set.rows.length || !!busy} onClick={exportSet}>{busy === 'export' ? 'Exporting…' : '⬇ Export test scenario'}</button>
                </div>
              </>
            )}
          </main>

          <div className="ts-pane" inert={!showArchive}>
            <aside className="ts-archive">
              <div className="ts-archive-head"><b>TS Archive</b><span className="muted small">{archive?.length ?? 0} saved</span></div>
              {!archive ? <p className="muted small">Loading…</p> : !archive.length ? <p className="muted small">Generated test scenarios are kept here.</p> : (
                archive.map((a) => (
                  <div key={a.id} className={'ts-item' + (set?.id === a.id ? ' sel' : '')}>
                    <button className="ts-item-main" onClick={() => open(a.id)} title={a.name}>
                      <b>{a.name}</b>
                      <span className="muted small">{a.group_names || '—'} · {a.count} scenario{a.count === 1 ? '' : 's'}</span>
                      <span className="muted small">{day(a.updated_at)}</span>
                    </button>
                    <button className="icon ts-item-del" title="Delete this test scenario" disabled={!!busy} onClick={() => remove(a)}>🗑</button>
                  </div>
                ))
              )}
            </aside>
          </div>
        </div>
      </div>
    </div>
  );
}
