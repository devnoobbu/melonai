import { useCallback, useEffect, useMemo, useState } from 'react';
import { usePersisted } from './usePersisted';
import { api, suiteApi, SuiteKey, E2eOverview, E2eScenario, E2eScenarioFields, E2eStage, E2eRunReport, E2eScenarioRun, E2eChange } from './api';
import { regBadge, fmtTime, fmtDur } from './RegressionReport';
import SearchToggle from './SearchToggle';
import ShotLink from './ShotLink';

// E2E tab: end-to-end scenarios (E2E-001...) across several app modules. They are not test cases: they never show in the
// Test cases, Bugs / Blocked tabs or the Test Report. Each scenario is one journey made of stages; a run shows every stage
// as Passed / Failed / Known bug (a check that fails on a bug already in Jira) / Blocked / Skipped, so one failing check
// does not hide the rest of the journey.
// The Sanity tab (SAN-001...) is the same page for the Sanity suite: a short after-deployment check built the same way.

type View = 'scenarios' | 'runs';
type SuiteApi = ReturnType<typeof suiteApi>;

/** What differs between the suite tabs. */
interface SuiteUi { key: SuiteKey; label: string; heading: string; blurb: string; dir: string; area: string; areaHint: string; newTitle: string }
const SUITES: Record<SuiteKey, SuiteUi> = {
  e2e: {
    key: 'e2e', label: 'E2E', heading: 'End-to-end scenarios', dir: 'tests/e2e/', area: 'Journey', areaHint: 'e.g. Checkout', newTitle: 'New E2E scenario',
    blurb: 'Journeys across modules on their own fresh data. Results stay on this tab (not in Test cases, Bugs / Blocked or the Test Report).',
  },
  sanity: {
    key: 'sanity', label: 'Sanity', heading: 'Sanity check', dir: 'tests/sanity/', area: 'Module', areaHint: 'e.g. Direct issue', newTitle: 'New sanity scenario',
    blurb: 'Quick check after each Dev deployment: sign-in, main screens and one pass of each core transaction. Run it before E2E / regression.',
  },
};

export default function E2EPage({ suite = 'e2e', activeRunId, headed, onStarted }: {
  suite?: SuiteKey; activeRunId: number | null; headed: boolean; onStarted: (runId: number) => void;
}) {
  const S = SUITES[suite];
  const sapi = useMemo(() => suiteApi(suite), [suite]);
  const [data, setData] = useState<E2eOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = usePersisted<View>(`${suite}.view`, 'scenarios');
  const [openRun, setOpenRun] = usePersisted<number | null>(`${suite}.openRun`, null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const load = useCallback(() => sapi.overview().then((d) => { setData(d); setError(null); }).catch((e) => setError((e as Error).message)), [sapi]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const t = setInterval(load, activeRunId ? 2000 : 15000);
    return () => clearInterval(t);
  }, [load, activeRunId]);

  const busy = activeRunId !== null;
  const start = async (opts: { scope?: 'all'; ids?: string[] }) => {
    try {
      const { runId } = await sapi.start({ ...opts, headed });
      setSelected(new Set());
      setView('runs'); setOpenRun(runId); setOpenId(null);
      onStarted(runId);
      load();
    } catch (e) { setError((e as Error).message); }
  };
  const rerun = async (id: number) => {
    try { await api.rerunRun(id); setOpenRun(id); onStarted(id); load(); } catch (e) { setError((e as Error).message); }
  };

  if (!data) return error ? <div className="error-bar">{error}</div> : <p className="muted">Loading…</p>;
  const included = data.scenarios.filter((s) => s.automated && s.enabled);
  const pick = data.scenarios.filter((s) => selected.has(s.id) && s.automated).map((s) => s.id);
  const isActiveE2e = data.runs.some((r) => r.id === activeRunId);

  return (
    <div className={'regression e2e suite-' + suite}>
      <div className="reg-bar e2e-bar">
        <div>
          <b>{S.heading}</b> <span className="muted">· {data.scenarios.length} scenario(s), {data.automated} automated, {included.length} included in “Run all”</span>
          <div className="muted small">{S.blurb}</div>
        </div>
        <div className="actions">
          <button className="btn primary" disabled={busy || !pick.length} onClick={() => start({ ids: pick })} title="Run the ticked scenarios">
            {busy && isActiveE2e ? 'Running…' : `▶ Run selected (${pick.length})`}
          </button>
          <button className="btn" disabled={busy || !included.length} onClick={() => start({})} title="Run every automated scenario that is included in Run all">▶ Run all included ({included.length})</button>
          <a className="btn" href={sapi.exportUrl([...selected])} download
            title={`Download the ${S.label} test cases (.xlsx, Test Case layout): one test case per stage, with the latest run of each scenario`}>
            ⬇ Export {selected.size ? `selected (${selected.size})` : 'all'}
          </a>
          <button className="btn" onClick={() => setCreating(true)}>＋ New scenario</button>
        </div>
      </div>
      {error && <div className="error-bar">{error}</div>}
      {busy && !isActiveE2e && <p className="note small">Run #{activeRunId} is in progress; a {S.label} run can start when it ends.</p>}

      <div className="td-chips reg-views">
        {(['scenarios', 'runs'] as View[]).map((v) => (
          <button key={v} className={'chip' + (view === v ? ' on' : '')} onClick={() => setView(v)}>
            {v === 'scenarios' ? `Scenarios (${data.scenarios.length})` : `Runs (${data.runs.length})`}
          </button>
        ))}
      </div>

      {view === 'scenarios' && <ScenarioList S={S} sapi={sapi} data={data} selected={selected} setSelected={setSelected} onOpen={setOpenId} onChanged={load} />}

      {view === 'runs' && (
        <div className="split">
          <div className="table-wrap">
            <table>
              <thead><tr><th>{S.label} run</th><th>Started</th><th>Scope</th><th>Status</th><th>Pass</th><th>Fail</th><th>Blocked</th><th>Duration</th><th>Rerun</th></tr></thead>
              <tbody>
                {data.runs.map((r) => (
                  <tr key={r.id} className={'click' + (openRun === r.id ? ' sel' : '')} onClick={() => setOpenRun(r.id)}>
                    <td className="mono">#{r.e2e_no}</td>
                    <td className="small">{fmtTime(r.started_at)}</td>
                    <td>{r.scope}{r.headed ? ' · headed' : ''}</td>
                    <td>{regBadge(r.status)}</td>
                    <td>{r.passed}</td><td>{r.failed + r.not_run}</td><td>{r.blocked}</td>
                    <td className="small">{r.finished_at ? fmtDur(new Date(r.finished_at).getTime() - new Date(r.started_at).getTime()) : 'running…'}</td>
                    <td>
                      {r.failed + r.blocked + r.not_run > 0 && r.status !== 'running' && (
                        <button className="btn small-btn" disabled={busy} title="Run the failed and blocked scenarios again inside this same run"
                          onClick={(e) => { e.stopPropagation(); rerun(r.id); }} aria-label="Rerun failed and blocked">↻</button>
                      )}
                    </td>
                  </tr>
                ))}
                {!data.runs.length && <tr><td colSpan={9} className="empty">No {S.label} runs yet. Tick scenarios and click “Run selected”.</td></tr>}
              </tbody>
            </table>
          </div>
          {openRun && data.runs.some((r) => r.id === openRun) && (
            <RunPanel S={S} sapi={sapi} runId={openRun} live={activeRunId === openRun} onOpen={setOpenId} onClose={() => setOpenRun(null)} />
          )}
        </div>
      )}

      {openId && (
        <ScenarioDrawer S={S} sapi={sapi} s={data.scenarios.find((x) => x.id === openId) ?? null} id={openId} busy={busy}
          onRun={() => start({ ids: [openId] })} onChanged={load} onClose={() => setOpenId(null)} />
      )}
      {creating && <ScenarioEditor S={S} sapi={sapi} onClose={() => setCreating(false)} onSaved={(id) => { setCreating(false); load(); setOpenId(id); }} />}
    </div>
  );
}

/** "9 stages: 6 passed · 2 known bugs · 1 failed" plus a small bar. */
export function StageSummary({ stages }: { stages: E2eStage[] }) {
  if (!stages.length) return <span className="muted small">—</span>;
  const n = (s: string) => stages.filter((x) => x.status === s).length;
  const parts: [string, number, string][] = [['passed', n('Passed'), 'seg-pass'], ['known bug', n('Known bug'), 'seg-known'], ['failed', n('Failed'), 'seg-fail'], ['blocked', n('Blocked'), 'seg-warn'], ['skipped', n('Skipped'), 'seg-skip']];
  return (
    <div className="e2e-sum">
      <div className="reg-bar-chart">{parts.map(([k, c, cls]) => c ? <span key={k} className={cls} style={{ width: `${(c / stages.length) * 100}%` }} title={`${c} ${k}`} /> : null)}</div>
      <span className="small muted">{stages.length} stages: {parts.filter(([, c]) => c).map(([k, c]) => `${c} ${k}`).join(' · ')}</span>
    </div>
  );
}

function ScenarioList({ S, sapi, data, selected, setSelected, onOpen, onChanged }: {
  S: SuiteUi; sapi: SuiteApi; data: E2eOverview; selected: Set<string>; setSelected: (s: Set<string>) => void; onOpen: (id: string) => void; onChanged: () => void;
}) {
  const [q, setQ] = usePersisted(`${S.key}.q`, '');
  const [areaF, setAreaF] = usePersisted(`${S.key}.area`, '');
  const areas = useMemo(() => [...new Set(data.scenarios.map((s) => s.area).filter(Boolean))], [data.scenarios]);
  const needle = q.trim().toLowerCase();
  const shown = data.scenarios.filter((s) => (!areaF || s.area === areaF) && (!needle || `${s.id} ${s.title} ${s.area} ${s.stories}`.toLowerCase().includes(needle)));
  const runnable = shown.filter((s) => s.automated);
  const all = runnable.length > 0 && runnable.every((s) => selected.has(s.id));
  const toggle = (id: string) => { const n = new Set(selected); n.has(id) ? n.delete(id) : n.add(id); setSelected(n); };
  const include = (s: E2eScenario, on: boolean) => sapi.update(s.id, { enabled: on }, on ? 'Included in Run all' : 'Left out of Run all').then(onChanged);
  return (
    <>
      <div className="filters">
        <SearchToggle placeholder={`Search ID, title, ${S.area.toLowerCase()} or story…`} value={q} onChange={setQ} />
        <select value={areaF} onChange={(e) => setAreaF(e.target.value)}><option value="">All {S.area.toLowerCase()}s</option>{areas.map((a) => <option key={a}>{a}</option>)}</select>
        <span className="muted">{shown.length} of {data.scenarios.length}</span>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr>
            <th><input type="checkbox" checked={all} disabled={!runnable.length} onChange={() => setSelected(all ? new Set() : new Set(runnable.map((s) => s.id)))} title="Select every automated scenario shown" /></th>
            <th>ID</th><th>{S.area}</th><th>Scenario</th><th title="Included in “Run all included”">Run all</th><th>Latest result</th><th>Stages</th><th>Known issues</th>
          </tr></thead>
          <tbody>
            {shown.map((s) => (
              <tr key={s.id} className="click" onClick={() => onOpen(s.id)}>
                <td onClick={(e) => e.stopPropagation()}><input type="checkbox" disabled={!s.automated} checked={selected.has(s.id)} onChange={() => toggle(s.id)} title={s.automated ? 'Select to run' : 'No automation yet'} /></td>
                <td className="mono">{s.id}</td>
                <td>{s.area}<div className="muted small">{s.priority}</div></td>
                <td>{s.title}{!s.automated && <span className="group-tag reg-out">not automated</span>}<div className="muted small">{s.stories}</div></td>
                <td onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={s.enabled} onChange={(e) => include(s, e.target.checked)} title="Included in “Run all included”" /></td>
                <td>{s.last_status ? <>{regBadge(s.last_status)}<div className="muted small">#{s.e2e_no} · {fmtTime(s.run_at)}</div></> : regBadge(s.automated ? 'Not Run Yet' : 'Not Automated')}</td>
                <td><StageSummary stages={s.stages_result} /></td>
                <td className="small">{knownKeys(s.known_issues).map((k) => <span key={k} className="mono e2e-key">{k}</span>)}</td>
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={8} className="empty">{data.scenarios.length ? 'No scenarios match.' : `No ${S.label} scenarios yet.`}</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** Jira keys (PROJ-307) and Dev finding keys (DEV-UNDO-TOTALS) named in the Known issues text. */
const knownKeys = (text: string) => [...new Set(text.match(/\b(?:[A-Z][A-Z0-9]+-\d+|DEV(?:-[A-Z]+)+)\b/g) ?? [])];

/** One stage with its checks (each check: Passed / Failed / Known bug with the Jira key). */
export function StageList({ stages }: { stages: E2eStage[] }) {
  if (!stages.length) return <p className="muted small">No stage results yet.</p>;
  return (
    <ol className="e2e-stages">
      {stages.map((st) => (
        <li key={st.seq} className={'e2e-stage st-' + st.status.toLowerCase().replace(/\s+/g, '-')}>
          <div className="e2e-stage-head">
            <span className="mono small">{st.seq}.</span> <b>{st.name}</b> {regBadge(st.status)}
            {st.known_issue && <span className="mono e2e-key">{st.known_issue}</span>}
            <span className="muted small">{fmtDur(st.duration_ms)}</span>
          </div>
          {st.detail && <div className="small e2e-detail">{st.detail}</div>}
          {st.checks.some((c) => c.status !== 'Passed') && (
            <ul className="e2e-checks">
              {st.checks.filter((c) => c.status !== 'Passed').map((c, i) => (
                <li key={i} className="small">{regBadge(c.status)} {c.name}{c.knownIssue && <span className="mono e2e-key">{c.knownIssue}</span>}{c.detail && <div className="muted">{c.detail}</div>}</li>
              ))}
            </ul>
          )}
          {st.checks.length > 0 && <div className="muted small">{st.checks.filter((c) => c.status === 'Passed').length} of {st.checks.length} checks passed</div>}
        </li>
      ))}
    </ol>
  );
}

function RunPanel({ S, sapi, runId, live, onOpen, onClose }: { S: SuiteUi; sapi: SuiteApi; runId: number; live: boolean; onOpen: (id: string) => void; onClose: () => void }) {
  const [rep, setRep] = useState<E2eRunReport | null>(null);
  const [log, setLog] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  useEffect(() => {
    const load = () => {
      sapi.runReport(runId).then(setRep).catch(() => setRep(null));
      if (showLog) api.run(runId).then((r) => setLog(r.log)).catch(() => {});
    };
    load();
    if (!live) return;
    const t = setInterval(load, 2500);
    return () => clearInterval(t);
  }, [sapi, runId, live, showLog]);
  if (!rep) return <div className="panel"><p className="muted">Loading…</p></div>;
  return (
    <div className="panel reg-report">
      <div className="panel-head">
        <h3>{S.label} run #{rep.run.e2e_no} {regBadge(rep.run.status)} <span className="muted small">{fmtTime(rep.run.started_at)} · {rep.run.scope}</span></h3>
        <button className="icon" onClick={onClose}>✕</button>
      </div>
      {rep.run.error && <pre className="err">{rep.run.error}</pre>}
      {rep.results.map((r) => (
        <div key={r.id} className="reg-fail">
          <div><a className="mono link-btn" onClick={() => onOpen(r.id)}>{r.id}</a> {r.title} {regBadge(r.status)} <span className="muted small">{fmtDur(r.duration_ms)}</span></div>
          <StageSummary stages={r.stages} />
          <StageList stages={r.stages} />
          {r.error && <pre className={r.status === 'Blocked' ? 'blocked-note' : 'err'}>{r.error}</pre>}
          {r.screenshot && <ShotLink file={r.screenshot} />}
        </div>
      ))}
      <button className="btn small-btn" onClick={() => setShowLog((v) => !v)}>{showLog ? 'Hide log' : 'Show log'}</button>
      {showLog && <pre className="log">{log ?? 'Loading…'}</pre>}
    </div>
  );
}

const TEXT_FIELDS: [keyof E2eScenarioFields, string, number][] = [
  ['objective', 'Objective', 3], ['preconditions', 'Pre-conditions', 3], ['test_data', 'Test data', 4], ['stages', 'Stages', 10],
  ['stage_cases', 'Stage test cases (one per stage, exported as test cases: "### Verify …", then Pre-conditions: / Test data: / Steps: / Expected:)', 16],
  ['expected', 'Expected end state', 4], ['stories', 'User stories', 1], ['known_issues', 'Known issues (expected failures)', 4], ['notes', 'Notes', 3],
];

function ScenarioDrawer({ S, sapi, s, id, busy, onRun, onChanged, onClose }: {
  S: SuiteUi; sapi: SuiteApi; s: E2eScenario | null; id: string; busy: boolean; onRun: () => void; onChanged: () => void; onClose: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [runs, setRuns] = useState<E2eScenarioRun[] | null>(null);
  const [changes, setChanges] = useState<E2eChange[] | null>(null);
  const [runIdx, setRunIdx] = useState(0);
  useEffect(() => {
    sapi.scenarioRuns(id).then(setRuns).catch(() => setRuns([]));
    sapi.changes(id).then(setChanges).catch(() => setChanges([]));
  }, [sapi, id, s?.run_id, s?.last_status, s?.updated_at, s?.stages_result.length]);
  if (!s) return null;
  if (editing) return <ScenarioEditor S={S} sapi={sapi} s={s} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); onChanged(); }} />;
  const run = runs?.[runIdx];
  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer e2e-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <h3><span className="mono">{s.id}</span> {regBadge(s.last_status ?? (s.automated ? 'Not Run Yet' : 'Not Automated'))} <span className="muted small">{S.label}</span></h3>
          <button className="icon" onClick={onClose}>✕</button>
        </div>
        <h2>{s.title}</h2>
        <p className="muted small">{s.area} · Priority {s.priority} · {s.enabled ? 'included in Run all' : 'left out of Run all'}{s.stories ? ` · ${s.stories}` : ''}</p>
        <div className="bug-btns">
          {s.automated && <button className="btn primary" disabled={busy} onClick={onRun}>▶ Run this scenario</button>}
          <button className="btn" onClick={() => setEditing(true)}>✏ Edit</button>
        </div>
        {!s.automated && <p className="note small">No automation yet: the spec in {S.dir} needs a test titled “{s.id} …”.</p>}

        <h4>Results {runs && runs.length > 1 && (
          <select value={runIdx} onChange={(e) => setRunIdx(Number(e.target.value))} className="e2e-run-pick">
            {runs.map((r, i) => <option key={r.run_id} value={i}>{S.label} run #{r.e2e_no} · {r.status} · {fmtTime(r.started_at)}</option>)}
          </select>
        )}</h4>
        {!runs ? <p className="muted small">Loading…</p> : !run ? <p className="note small">Not run yet.</p> : <>
          <p className="muted small">{S.label} run #{run.e2e_no} · {fmtTime(run.started_at)} · {fmtDur(run.duration_ms)} · {regBadge(run.status)}</p>
          <StageSummary stages={run.stages} />
          <StageList stages={run.stages} />
          {run.error && <pre className={run.status === 'Blocked' ? 'blocked-note' : 'err'}>{run.error}</pre>}
          {run.screenshot && <ShotLink file={run.screenshot} />}
        </>}

        {TEXT_FIELDS.map(([k, label]) => s[k] ? (
          <div className="field" key={k}><div className="field-label">{label}</div><div className="e2e-text">{String(s[k])}</div></div>
        ) : null)}

        <h4>Change history</h4>
        {!changes ? <p className="muted small">Loading…</p> : !changes.length ? <p className="muted small">No changes.</p> : (
          <ul className="tl">
            {changes.map((c, i) => (
              <li key={i} className="t-note">
                <span className="small"><b>{c.field === 'created' ? 'Created' : `Changed ${c.field}`}</b> <span className="muted">· {fmtTime(c.at)}</span></span>
                {c.reason && <div className="detail">Reason: {c.reason}</div>}
                {c.field !== 'created' && <div className="detail muted">{(c.old_value || '(empty)').slice(0, 300)} → {(c.new_value || '(empty)').slice(0, 300)}</div>}
              </li>
            ))}
          </ul>
        )}
      </aside>
    </div>
  );
}

function ScenarioEditor({ S, sapi, s, onClose, onSaved }: { S: SuiteUi; sapi: SuiteApi; s?: E2eScenario; onClose: () => void; onSaved: (id: string) => void }) {
  const [f, setF] = useState<E2eScenarioFields>(() => ({
    title: s?.title ?? '', area: s?.area ?? '', objective: s?.objective ?? '', preconditions: s?.preconditions ?? '', test_data: s?.test_data ?? '',
    stages: s?.stages ?? '', stage_cases: s?.stage_cases ?? '', expected: s?.expected ?? '', stories: s?.stories ?? '', known_issues: s?.known_issues ?? '',
    priority: s?.priority ?? 'High', notes: s?.notes ?? '', enabled: s?.enabled ?? true,
  }));
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const set = <K extends keyof E2eScenarioFields>(k: K, v: E2eScenarioFields[K]) => setF((x) => ({ ...x, [k]: v }));
  const save = async () => {
    setErr(null);
    try {
      if (s) {
        const changed = Object.fromEntries(Object.entries(f).filter(([k, v]) => v !== (s as unknown as Record<string, unknown>)[k]));
        await sapi.update(s.id, changed, reason);
        onSaved(s.id);
      } else onSaved((await sapi.create(f, reason)).id);
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer case-editor" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h3>{s ? <>Edit <span className="mono">{s.id}</span></> : S.newTitle}</h3><button className="icon" onClick={onClose}>✕</button></div>
        <label className="field"><div className="field-label">Title</div><input value={f.title} onChange={(e) => set('title', e.target.value)} /></label>
        <label className="field"><div className="field-label">{S.area} / area</div><input value={f.area} onChange={(e) => set('area', e.target.value)} placeholder={S.areaHint} /></label>
        <label className="field"><div className="field-label">Priority</div>
          <select value={f.priority} onChange={(e) => set('priority', e.target.value)}><option>High</option><option>Medium</option><option>Low</option></select></label>
        <label className="check field"><input type="checkbox" checked={f.enabled} onChange={(e) => set('enabled', e.target.checked)} /> Included in “Run all included”</label>
        {TEXT_FIELDS.map(([k, label, rows]) => (
          <label className="field" key={k}><div className="field-label">{label}</div>
            <textarea rows={rows} value={String(f[k])} onChange={(e) => set(k, e.target.value as never)} /></label>
        ))}
        <label className="field"><div className="field-label">Reason for the change</div><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Kept in the change history" /></label>
        {err && <div className="error-bar">{err}</div>}
        <div className="bug-btns"><button className="btn primary" disabled={!f.title.trim()} onClick={save}>{s ? 'Save' : 'Create'}</button><button className="btn" onClick={onClose}>Cancel</button></div>
      </aside>
    </div>
  );
}
