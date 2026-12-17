import { useEffect, useState } from 'react';
import { api, DefectMap, DefectTrackerPlan } from './api';
import { usePersisted } from './usePersisted';

/**
 * Export results → Defect Tracker: the team's Defect Tracker Template (newest one in AI Terminal → Project knowledge) filled
 * with the Bug tickets of the Jira board, cancelled tickets left out. Pick the sprints (none = all); a bug is listed under
 * the sprint it was reported in. Jira has its own statuses and no severity, so they are mapped to the template's lists here.
 */
const day = (iso: string) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '');

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export default function DefectTrackerExport({ onClose }: { onClose: () => void }) {
  const [picked, setPicked] = usePersisted<string[]>('defects.sprints', []);
  const [maps, setMaps] = usePersisted<{ statusMap: DefectMap; severityMap: DefectMap; priorityMap: DefectMap }>('defects.maps', { statusMap: {}, severityMap: {}, priorityMap: {} });
  const [env, setEnv] = usePersisted('defects.env', { browser: 'Google Chrome', os: 'Windows 11' });
  const [plan, setPlan] = useState<DefectTrackerPlan | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [building, setBuilding] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.defectTrackerPlan().then((p) => live && setPlan(p)).catch((e) => live && setErr(e.message));
    return () => { live = false; };
  }, []);

  const sprints = plan?.sprints ?? [];
  const chosen = picked.filter((s) => sprints.some((p) => p.name === s)); // drops sprints no longer on the board
  const bugs = (plan?.bugs ?? []).filter((b) => !chosen.length || chosen.includes(b.sprint));
  const toggle = (s: string) => setPicked(chosen.includes(s) ? chosen.filter((p) => p !== s) : [...chosen, s]);
  const value = (m: keyof typeof maps, k: string) => maps[m][k] || plan?.defaults[m][k] || '';
  const setMap = (m: keyof typeof maps, k: string, v: string) => setMaps({ ...maps, [m]: { ...maps[m], [k]: v } });
  const statuses = Object.keys(plan?.defaults.statusMap ?? {});
  const priorities = Object.keys(plan?.defaults.priorityMap ?? {});
  const sprintPart = chosen.length ? chosen.map((s) => s.replace(/^[A-Z][A-Z0-9]*\s+(?=Sprint\b)/i, '')).join(', ') : 'All sprints';
  const defaultName = `Melon QA Defect Tracker - ${sprintPart} ${new Date().toISOString().slice(0, 10)}`;

  const generate = async () => {
    if (!plan) return;
    setBuilding(true); setErr(null);
    const pick = (m: keyof typeof maps, keys: string[]) => Object.fromEntries(keys.map((k) => [k, value(m, k)]));
    try {
      const out = await api.defectTrackerExport({
        sprints: chosen, name, browser: env.browser, os: env.os,
        statusMap: pick('statusMap', statuses), severityMap: pick('severityMap', priorities), priorityMap: pick('priorityMap', priorities),
      });
      save(out.blob, out.name);
      setNote(`Downloaded ${out.name}`);
    } catch (e) { setErr((e as Error).message); }
    finally { setBuilding(false); }
  };

  return (
    <div className="overlay" onClick={() => !building && onClose()}>
      <aside className="drawer export-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h3>Defect Tracker</h3><button className="icon" onClick={onClose}>✕</button></div>
        <p className="muted small">The defect tracker filled with the Bug tickets of the Jira board, one row per bug. Cancelled tickets are left out.</p>
        {err && <div className="error-bar">{err}</div>}
        {!plan && !err && <p className="muted small"><span className="ts-spin" /> Reading the Jira board…</p>}

        {plan && <>
          <h4>Template</h4>
          <p className="small"><b>{plan.template.name}</b> <span className="muted">· uploaded {day(plan.template.uploadedAt)} · newest in AI Terminal → Project knowledge</span></p>

          <h4>Sprints</h4>
          <div className="export-groups">
            {sprints.map((s) => (
              <label key={s.name} className={'chip' + (chosen.includes(s.name) ? ' on' : '')} title={s.cancelled ? `${s.cancelled} cancelled bug${s.cancelled === 1 ? '' : 's'} left out` : undefined}>
                <input type="checkbox" checked={chosen.includes(s.name)} onChange={() => toggle(s.name)} disabled={building} /> {s.name} <span className="chip-count">{s.count}</span>
              </label>
            ))}
            {chosen.length > 0 && <button className="btn" onClick={() => setPicked([])} disabled={building}>Clear (all sprints)</button>}
          </div>
          <p className="muted small">None ticked = every sprint. A bug counts in the sprint it was reported in, even if it was carried over.{plan.cancelled ? ` ${plan.cancelled} cancelled ticket${plan.cancelled === 1 ? '' : 's'} left out.` : ''}</p>

          <h4>Jira status → tracker status</h4>
          <div className="report-grid">
            {statuses.map((s) => (
              <label key={s}><span className="field-label">{s}</span>
                <select value={value('statusMap', s)} onChange={(e) => setMap('statusMap', s, e.target.value)} disabled={building}>
                  {plan.lists.statuses.map((o) => <option key={o}>{o}</option>)}
                </select>
              </label>
            ))}
          </div>

          <h4>Jira priority → severity and priority</h4>
          <div className="dt-map">
            {priorities.map((p) => (
              <div key={p} className="report-grid">
                <label><span className="field-label">{p}: severity</span>
                  <select value={value('severityMap', p)} onChange={(e) => setMap('severityMap', p, e.target.value)} disabled={building}>
                    {plan.lists.severities.map((o) => <option key={o}>{o}</option>)}
                  </select>
                </label>
                <label><span className="field-label">{p}: priority</span>
                  <select value={value('priorityMap', p)} onChange={(e) => setMap('priorityMap', p, e.target.value)} disabled={building}>
                    {plan.lists.priorities.map((o) => <option key={o}>{o}</option>)}
                  </select>
                </label>
              </div>
            ))}
          </div>

          <h4>Environment details</h4>
          <div className="report-grid">
            <label><span className="field-label">Browser</span><input value={env.browser} onChange={(e) => setEnv({ ...env, browser: e.target.value })} disabled={building} /></label>
            <label><span className="field-label">OS</span><input value={env.os} onChange={(e) => setEnv({ ...env, os: e.target.value })} disabled={building} /></label>
          </div>
          <p className="muted small">Added to each bug with the build and the ticket's test data.</p>

          <h4>Bugs ({bugs.length})</h4>
          {!bugs.length ? <p className="note">No bug tickets in {chosen.length ? 'these sprints' : 'the board'}.</p> : (
            <ul className="dt-bugs">
              {bugs.map((b) => (
                <li key={b.key}>
                  <a href={b.url} target="_blank" rel="noreferrer"><b>{b.key}</b></a>
                  <span className="dt-bug-title" title={b.summary}>{b.summary}</span>
                  <span className="muted small">{b.sprint} · {b.status} → {value('statusMap', b.status)}</span>
                </li>
              ))}
            </ul>
          )}
        </>}

        <h4>File name</h4>
        <input className="export-name" type="text" name="defects-file-name" autoComplete="off" spellCheck={false}
          data-lpignore="true" data-1p-ignore="true" data-form-type="other" value={name} onChange={(e) => setName(e.target.value)} placeholder={defaultName} disabled={building} />
        <p className="muted small">Leave empty for the default: <b>{defaultName}.xlsx</b></p>

        <div className="editor-btns">
          <button className="btn primary" disabled={building || !plan || !bugs.length} onClick={generate}>
            {building ? <><span className="ts-spin" /> Building…</> : `⬇ Download ${bugs.length} bug${bugs.length === 1 ? '' : 's'}`}
          </button>
          <button className="btn" onClick={onClose} disabled={building}>Close</button>
        </div>
        {note && <div className="rtm-result small"><p>{note}</p></div>}
      </aside>
    </div>
  );
}
