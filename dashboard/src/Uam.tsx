import { useCallback, useEffect, useMemo, useState } from 'react';
import { usePersisted } from './usePersisted';
import { api, uamApi, UamCase, UamChange, UamFields, UamListed, UamRun, UamRunReport } from './api';
import { fmtTime, fmtDur, regBadge } from './RegressionReport';
import SearchToggle from './SearchToggle';
import ShotLink from './ShotLink';

// User Access Management tab: test cases (UAM-001...) that check the roles of the app under test work as intended. They are kept
// apart from the Test cases tab; every edit is kept in the change history. Automation lives in tests/uam (Playwright project
// "uam"); runs from here are "Access run #n" and never touch the SIT statuses, Bugs / Blocked or the Test Report.

type View = 'cases' | 'runs';

const TEXT_FIELDS: [keyof UamFields, string, number][] = [
  ['description', 'Description', 3], ['preconditions', 'Pre-conditions', 3], ['test_data', 'Test data', 3],
  ['steps', 'Test steps', 8], ['expected', 'Expected result', 5], ['requirement_ids', 'Requirement IDs', 1], ['notes', 'Notes / comments', 3],
];

const resultOf = (c: UamListed) => c.last_status ?? (c.automated ? 'Not Run Yet' : 'Not Automated');

export default function UamPage({ activeRunId, headed, onStarted }: { activeRunId: number | null; headed: boolean; onStarted: (runId: number) => void }) {
  const [cases, setCases] = useState<UamListed[] | null>(null);
  const [runs, setRuns] = useState<UamRun[]>([]);
  const [statuses, setStatuses] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = usePersisted<View>('uam.view', 'cases');
  const [openRun, setOpenRun] = usePersisted<number | null>('uam.openRun', null);
  const [q, setQ] = usePersisted('uam.q', '');
  const [areaF, setAreaF] = usePersisted('uam.area', '');
  const [roleF, setRoleF] = usePersisted('uam.role', '');
  const [statusF, setStatusF] = usePersisted('uam.status', '');
  const [resultF, setResultF] = usePersisted('uam.result', '');
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const load = useCallback(() => uamApi.overview().then((d) => { setCases(d.cases); setRuns(d.runs); setStatuses(d.statuses); setError(null); }).catch((e) => setError((e as Error).message)), []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { const t = setInterval(load, activeRunId ? 2500 : 15000); return () => clearInterval(t); }, [load, activeRunId]);

  const areas = useMemo(() => [...new Set((cases ?? []).map((c) => c.area).filter(Boolean))], [cases]);
  const roles = useMemo(() => [...new Set((cases ?? []).flatMap((c) => c.role.split(',').map((r) => r.trim())).filter(Boolean))], [cases]);
  if (!cases) return error ? <div className="error-bar">{error}</div> : <p className="muted">Loading…</p>;

  const busy = activeRunId !== null;
  const isActiveUam = runs.some((r) => r.id === activeRunId);
  const start = async (ids?: string[]) => {
    try {
      const { runId } = await uamApi.start({ ids, headed });
      setSelected(new Set());
      setView('runs'); setOpenRun(runId); setOpenId(null);
      onStarted(runId);
      load();
    } catch (e) { setError((e as Error).message); }
  };
  const rerun = async (id: number) => {
    try { await api.rerunRun(id); setOpenRun(id); onStarted(id); load(); } catch (e) { setError((e as Error).message); }
  };

  const needle = q.trim().toLowerCase();
  const shown = cases.filter((c) => (!areaF || c.area === areaF) && (!roleF || c.role.split(',').some((r) => r.trim() === roleF)) && (!statusF || c.status === statusF)
    && (!resultF || resultOf(c) === resultF)
    && (!needle || `${c.id} ${c.name} ${c.area} ${c.role} ${c.requirement_ids}`.toLowerCase().includes(needle)));
  const results = [...new Set(cases.map(resultOf))];
  const automated = cases.filter((c) => c.automated);
  const pick = cases.filter((c) => selected.has(c.id) && c.automated).map((c) => c.id);
  const shownAuto = shown.filter((c) => c.automated);
  const allShownPicked = shownAuto.length > 0 && shownAuto.every((c) => selected.has(c.id));
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const toggleShown = () => setSelected((s) => { const n = new Set(s); shownAuto.forEach((c) => (allShownPicked ? n.delete(c.id) : n.add(c.id))); return n; });
  const open = cases.find((c) => c.id === openId) ?? null;

  return (
    <div className="regression uam">
      <div className="reg-bar e2e-bar">
        <div>
          <b>User Access Management</b> <span className="muted">· {cases.length} case(s), {automated.length} automated, {cases.filter((c) => c.status === 'Ready').length} ready</span>
          <div className="muted small">What each role can see and do, assignment rules, combined roles, sign-in and enforcement. Runs use the probe account (Viewer test account), whose roles are changed per case and put back. Results stay on this tab.</div>
        </div>
        <div className="actions">
          <button className="btn primary" disabled={busy || !pick.length} onClick={() => start(pick)} title="Run the ticked automated cases">
            {busy && isActiveUam ? 'Running…' : `▶ Run selected (${pick.length})`}
          </button>
          <button className="btn" disabled={busy || !automated.length} onClick={() => start()} title="Run every automated access case (long: each case signs in as the probe account)">▶ Run all automated ({automated.length})</button>
          <button className="btn" onClick={() => setCreating(true)}>＋ New case</button>
        </div>
      </div>
      {error && <div className="error-bar">{error}</div>}
      {busy && !isActiveUam && <p className="note small">Run #{activeRunId} is in progress; an Access run can start when it ends.</p>}

      <div className="td-chips reg-views">
        {(['cases', 'runs'] as View[]).map((v) => (
          <button key={v} className={'chip' + (view === v ? ' on' : '')} onClick={() => setView(v)}>
            {v === 'cases' ? `Cases (${cases.length})` : `Runs (${runs.length})`}
          </button>
        ))}
      </div>

      {view === 'cases' && <>
        <div className="filters">
          <SearchToggle placeholder="Search ID, name, area, role or story…" value={q} onChange={setQ} />
          <select value={areaF} onChange={(e) => setAreaF(e.target.value)}><option value="">All areas</option>{areas.map((a) => <option key={a}>{a}</option>)}</select>
          <select value={roleF} onChange={(e) => setRoleF(e.target.value)}><option value="">All roles</option>{roles.map((r) => <option key={r}>{r}</option>)}</select>
          <select value={statusF} onChange={(e) => setStatusF(e.target.value)}><option value="">All statuses</option>{statuses.map((s) => <option key={s}>{s}</option>)}</select>
          <select value={resultF} onChange={(e) => setResultF(e.target.value)}><option value="">All results</option>{results.map((s) => <option key={s}>{s}</option>)}</select>
          <span className="muted">{shown.length} of {cases.length}</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead><tr>
              <th><input type="checkbox" checked={allShownPicked} disabled={!shownAuto.length} onChange={toggleShown} aria-label="Select every automated case shown" /></th>
              <th>ID</th><th>Area</th><th>Role</th><th>Test case</th><th>Priority</th><th>Status</th><th>Last result</th><th>Story</th>
            </tr></thead>
            <tbody>
              {shown.map((c) => (
                <tr key={c.id} className="click" onClick={() => setOpenId(c.id)}>
                  <td onClick={(e) => e.stopPropagation()}>
                    <input type="checkbox" checked={selected.has(c.id)} disabled={!c.automated} onChange={() => toggle(c.id)} aria-label={`Select ${c.id}`} title={c.automated ? 'Include in Run selected' : 'No automation yet'} />
                  </td>
                  <td className="mono">{c.id}</td><td>{c.area}</td><td>{c.role}</td><td>{c.name}</td><td>{c.priority}</td><td>{c.status}</td>
                  <td>{regBadge(resultOf(c))}{c.run_no && <div className="muted small">#{c.run_no} · {fmtTime(c.run_at)}</div>}</td>
                  <td className="small">{c.requirement_ids}</td>
                </tr>
              ))}
              {!shown.length && <tr><td colSpan={9} className="empty">{cases.length ? 'No cases match.' : 'No access management cases yet. Click “New case”.'}</td></tr>}
            </tbody>
          </table>
        </div>
      </>}

      {view === 'runs' && (
        <div className="split">
          <div className="table-wrap">
            <table>
              <thead><tr><th>Access run</th><th>Started</th><th>Scope</th><th>Status</th><th>Pass</th><th>Fail</th><th>Blocked</th><th>Duration</th><th>Rerun</th></tr></thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id} className={'click' + (openRun === r.id ? ' sel' : '')} onClick={() => setOpenRun(r.id)}>
                    <td className="mono">#{r.run_no}</td>
                    <td className="small">{fmtTime(r.started_at)}</td>
                    <td>{r.scope}{r.headed ? ' · headed' : ''}</td>
                    <td>{regBadge(r.status)}</td>
                    <td>{r.passed}</td><td>{r.failed + r.not_run}</td><td>{r.blocked}</td>
                    <td className="small">{r.finished_at ? fmtDur(new Date(r.finished_at).getTime() - new Date(r.started_at).getTime()) : 'running…'}</td>
                    <td>
                      {r.failed + r.blocked + r.not_run > 0 && r.status !== 'running' && (
                        <button className="btn small-btn" disabled={busy} title="Run the failed and blocked cases again inside this same run"
                          onClick={(e) => { e.stopPropagation(); rerun(r.id); }} aria-label="Rerun failed and blocked">↻</button>
                      )}
                    </td>
                  </tr>
                ))}
                {!runs.length && <tr><td colSpan={9} className="empty">No Access runs yet. Tick cases and click “Run selected”.</td></tr>}
              </tbody>
            </table>
          </div>
          {openRun && runs.some((r) => r.id === openRun) && (
            <RunPanel runId={openRun} live={activeRunId === openRun} onOpen={setOpenId} onClose={() => setOpenRun(null)} />
          )}
        </div>
      )}

      {open && <CaseDrawer c={open} busy={busy} onRun={() => start([open.id])} onChanged={load} onClose={() => setOpenId(null)} />}
      {creating && <CaseEditor statuses={statuses} onClose={() => setCreating(false)} onSaved={(id) => { setCreating(false); load(); setOpenId(id); }} />}
    </div>
  );
}

function RunPanel({ runId, live, onOpen, onClose }: { runId: number; live: boolean; onOpen: (id: string) => void; onClose: () => void }) {
  const [rep, setRep] = useState<UamRunReport | null>(null);
  const [log, setLog] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  useEffect(() => {
    const load = () => {
      uamApi.runReport(runId).then(setRep).catch(() => setRep(null));
      if (showLog) api.run(runId).then((r) => setLog(r.log)).catch(() => {});
    };
    load();
    if (!live) return;
    const t = setInterval(load, 2500);
    return () => clearInterval(t);
  }, [runId, live, showLog]);
  if (!rep) return <div className="panel"><p className="muted">Loading…</p></div>;
  return (
    <div className="panel reg-report">
      <div className="panel-head">
        <h3>Access run #{rep.run.run_no} {regBadge(rep.run.status)} <span className="muted small">{fmtTime(rep.run.started_at)} · {rep.run.scope}</span></h3>
        <button className="icon" onClick={onClose}>✕</button>
      </div>
      {rep.run.error && <pre className="err">{rep.run.error}</pre>}
      {rep.results.map((r) => (
        <div key={r.id} className="reg-fail">
          <div><a className="mono link-btn" onClick={() => onOpen(r.id)}>{r.id}</a> {r.name} {regBadge(r.status)} <span className="muted small">{fmtDur(r.duration_ms)}</span></div>
          {r.error && <pre className={r.status === 'Blocked' ? 'blocked-note' : 'err'}>{r.error}</pre>}
          {r.screenshot && <ShotLink file={r.screenshot} />}
        </div>
      ))}
      <button className="btn small-btn" onClick={() => setShowLog((v) => !v)}>{showLog ? 'Hide log' : 'Show log'}</button>
      {showLog && <pre className="log">{log ?? 'Loading…'}</pre>}
    </div>
  );
}

function CaseDrawer({ c, busy, onRun, onChanged, onClose }: { c: UamListed; busy: boolean; onRun: () => void; onChanged: () => void; onClose: () => void }) {
  const [editing, setEditing] = useState(false);
  const [changes, setChanges] = useState<UamChange[] | null>(null);
  useEffect(() => { uamApi.changes(c.id).then(setChanges).catch(() => setChanges([])); }, [c.id, c.updated_at]);
  if (editing) return <CaseEditor c={c} statuses={['Draft', 'Ready', 'Needs update']} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); onChanged(); }} />;
  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer e2e-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h3><span className="mono">{c.id}</span> {regBadge(resultOf(c))} <span className="muted small">{c.status}</span></h3><button className="icon" onClick={onClose}>✕</button></div>
        <h2>{c.name}</h2>
        <p className="muted small">{c.area} · {c.role || 'no role set'} · Priority {c.priority} · {c.automated ? 'automated (tests/uam)' : 'no automation yet'}</p>
        <div className="bug-btns">
          <button className="btn" onClick={() => setEditing(true)}>✏ Edit</button>
          {c.automated && <button className="btn primary" disabled={busy} onClick={onRun} title="Run this case now">▶ Run</button>}
        </div>
        {c.last_status && (
          <div className="field">
            <div className="field-label">Last result · Access run #{c.run_no} · {fmtTime(c.run_at)} · {fmtDur(c.duration_ms)}</div>
            {c.last_error && <pre className={c.last_status === 'Blocked' ? 'blocked-note' : 'err'}>{c.last_error}</pre>}
            {c.screenshot && <ShotLink file={c.screenshot} />}
          </div>
        )}
        {TEXT_FIELDS.map(([k, label]) => c[k] ? <div className="field" key={k}><div className="field-label">{label}</div><div className="e2e-text">{String(c[k])}</div></div> : null)}
        <h4>Change history</h4>
        {!changes ? <p className="muted small">Loading…</p> : !changes.length ? <p className="muted small">No changes.</p> : (
          <ul className="tl">
            {changes.map((x, i) => (
              <li key={i} className="t-note">
                <span className="small"><b>{x.field === 'created' ? 'Created' : `Changed ${x.field}`}</b> <span className="muted">· {fmtTime(x.at)}</span></span>
                {x.reason && <div className="detail">Reason: {x.reason}</div>}
                {x.field !== 'created' && <div className="detail muted">{(x.old_value || '(empty)').slice(0, 300)} → {(x.new_value || '(empty)').slice(0, 300)}</div>}
              </li>
            ))}
          </ul>
        )}
      </aside>
    </div>
  );
}

function CaseEditor({ c, statuses, onClose, onSaved }: { c?: UamCase; statuses: string[]; onClose: () => void; onSaved: (id: string) => void }) {
  const [f, setF] = useState<UamFields>(() => ({
    area: c?.area ?? '', role: c?.role ?? '', name: c?.name ?? '', description: c?.description ?? '', preconditions: c?.preconditions ?? '', test_data: c?.test_data ?? '',
    steps: c?.steps ?? '', expected: c?.expected ?? '', priority: c?.priority ?? 'Medium', requirement_ids: c?.requirement_ids ?? '', notes: c?.notes ?? '', status: c?.status ?? 'Draft',
  }));
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof UamFields, v: string) => setF((x) => ({ ...x, [k]: v }));
  const save = async () => {
    setErr(null);
    try {
      if (c) {
        await uamApi.update(c.id, Object.fromEntries(Object.entries(f).filter(([k, v]) => v !== (c as unknown as Record<string, string>)[k])), reason);
        onSaved(c.id);
      } else onSaved((await uamApi.create(f, reason)).id);
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer case-editor" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h3>{c ? <>Edit <span className="mono">{c.id}</span></> : 'New access management case'}</h3><button className="icon" onClick={onClose}>✕</button></div>
        <label className="field"><div className="field-label">Test case name</div><input value={f.name} onChange={(e) => set('name', e.target.value)} /></label>
        <label className="field"><div className="field-label">Area</div><input value={f.area} onChange={(e) => set('area', e.target.value)} placeholder="e.g. Role assignment" /></label>
        <label className="field"><div className="field-label">Role / roles (comma separated)</div><input value={f.role} onChange={(e) => set('role', e.target.value)} placeholder="e.g. Maker, Approver" /></label>
        <label className="field"><div className="field-label">Priority</div>
          <select value={f.priority} onChange={(e) => set('priority', e.target.value)}><option>High</option><option>Medium</option><option>Low</option></select></label>
        <label className="field"><div className="field-label">Status</div>
          <select value={f.status} onChange={(e) => set('status', e.target.value)}>{statuses.map((s) => <option key={s}>{s}</option>)}</select></label>
        {TEXT_FIELDS.map(([k, label, rows]) => (
          <label className="field" key={k}><div className="field-label">{label}</div><textarea rows={rows} value={f[k]} onChange={(e) => set(k, e.target.value)} /></label>
        ))}
        <label className="field"><div className="field-label">Reason for the change</div><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Kept in the change history" /></label>
        {err && <div className="error-bar">{err}</div>}
        <div className="bug-btns"><button className="btn primary" disabled={!f.name.trim()} onClick={save}>{c ? 'Save' : 'Create'}</button><button className="btn" onClick={onClose}>Cancel</button></div>
      </aside>
    </div>
  );
}
