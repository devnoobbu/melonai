import { usePersisted } from './usePersisted';
import { useEffect, useState } from 'react';
import { api, Issue, TimelineItem } from './api';
import ShotLink from './ShotLink';
import { statusLabel } from './status';

const fmt = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : '—');
const badge = (s: string) => <span className={'badge s-' + s.toLowerCase().replace(/\s+/g, '-')}>{statusLabel(s)}</span>;

// How each ledger entry reads in the timeline: [headline, tone].
function describe(it: TimelineItem): [string, string] {
  const k = it.kind ?? 'Issue';
  const run = it.runId ? ` (run #${it.runId})` : '';
  switch (it.type) {
    case 'run': return [`Run #${it.runId}: ${statusLabel(it.status ?? '')}`, it.status === 'Failed' ? 't-bad' : it.status === 'Passed' ? 't-good' : 't-warn'];
    case 'opened': return [`${k} opened${run}`, 't-bad'];
    case 'reopened': return [`${k} reopened${run} - it came back`, 't-bad'];
    case 'resolved': return [k === 'Bug' ? `Bug resolved${run}` : `Blocker lifted${run}`, 't-good'];
    case 'reclassified': return [`Bug reclassified as not-a-bug${run}`, 't-warn'];
    case 'override': return [`Tester changed result ${statusLabel(it.from ?? '?')} → ${statusLabel(it.status ?? '')}${run}`, 't-note'];
    case 'override_reset': return [`Tester reverted to the automation result${run}`, 't-note'];
    case 'note': return ['Note', 't-note'];
    case 'ticket_filed': return ['Ticket marked as created', 't-note'];
    case 'ticket_unfiled': return ['Ticket mark removed', 't-note'];
    case 'jira_linked': return [it.from ? `Jira ticket changed ${it.from} → ${it.status}` : `Linked to Jira ticket ${it.status}`, 't-note'];
    case 'jira_unlinked': return [`Jira ticket ${it.from ?? ''} unlinked`, 't-note'];
    case 'created': return ['Test case created', 't-note'];
    case 'edited': return [`Test case edited: ${it.status ?? ''}`, 't-note'];
    default: return [it.type, ''];
  }
}

/** Permanent, newest-first story of one test case, with an append-only note box. */
export function Timeline({ id, refreshKey, onOpenRun }: { id: string; refreshKey?: unknown; onOpenRun?: (id: number) => void }) {
  const [items, setItems] = useState<TimelineItem[] | null>(null);
  const [text, setText] = useState('');
  const load = () => api.timeline(id).then(setItems).catch(() => setItems([]));
  useEffect(() => { setItems(null); load(); }, [id, refreshKey]);
  const add = async () => { if (!text.trim()) return; await api.addNote(id, text.trim()); setText(''); await load(); };
  return (
    <div>
      <div className="note-form">
        <textarea rows={2} placeholder="Add a note to this case history (kept permanently)…" value={text} onChange={(e) => setText(e.target.value)} />
        <button className="btn small-btn primary" disabled={!text.trim()} onClick={add}>Add note</button>
      </div>
      {!items ? <p className="muted small">Loading…</p> : !items.length ? <p className="muted small">Nothing recorded yet.</p> : (
        <ul className="tl">
          {items.map((it, i) => {
            const [head, tone] = describe(it);
            return (
              <li key={i} className={tone}>
                <span className="small">
                  <b>{head}</b> <span className="muted">· {fmt(it.at)}</span>
                  {it.type === 'run' && onOpenRun && it.runId && <> · <a href="#" onClick={(e) => { e.preventDefault(); onOpenRun(it.runId!); }}>open run</a></>}
                  {it.screenshot && <> · <ShotLink file={it.screenshot} label="screenshot" /></>}
                </span>
                {it.detail && <div className="detail">{it.detail}</div>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** Registry of every bug / blocker ever raised: still open, resolved, or reclassified. Nothing is dropped. */
export default function IssueHistoryPage({ kind, refreshKey, onOpenCase }: { kind: 'Bug' | 'Blocked'; refreshKey: unknown; onOpenCase: (id: string) => void }) {
  const [rows, setRows] = useState<Issue[] | null>(null);
  const [q, setQ] = usePersisted('history.' + kind + '.q', '');
  const [status, setStatus] = usePersisted('history.' + kind + '.status', '');
  const [moduleF, setModuleF] = usePersisted('history.' + kind + '.module', '');
  useEffect(() => { api.issues().then(setRows).catch(() => setRows([])); }, [refreshKey]);
  if (!rows) return <p className="muted">Loading…</p>;

  const needle = q.trim().toLowerCase();
  const shown = rows.filter((r) => r.kind === kind && (!status || r.status === status) && (!moduleF || r.module === moduleF)
    && (!needle || `${r.test_case_id} ${r.name} ${r.summary}`.toLowerCase().includes(needle)));
  const count = (k: string, s: string) => rows.filter((r) => r.kind === k && r.status === s).length;

  return (
    <div>
      <div className="filters">
        <input placeholder="Search by test case ID, name or reason…" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={status} onChange={(e) => setStatus(e.target.value)}><option value="">Any status</option><option>Open</option><option>Resolved</option>{kind === 'Bug' && <option>Reclassified</option>}</select>
        <select value={moduleF} onChange={(e) => setModuleF(e.target.value)}>
          <option value="">All modules</option>
          {[...new Set(rows.filter((r) => r.kind === kind).map((r) => r.module ?? ''))].sort().map((m) => <option key={m}>{m}</option>)}
        </select>
        <span className="muted">
          Bugs: {count('Bug', 'Open')} open · {count('Bug', 'Resolved')} resolved · {count('Bug', 'Reclassified')} reclassified ·
          Blocked: {count('Blocked', 'Open')} open · {count('Blocked', 'Resolved')} lifted
        </span>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Case</th><th>Kind</th><th>Status</th><th>Module</th><th>Test case</th><th>First seen</th><th>Last seen</th><th>Runs</th><th>Reopened</th><th>Resolved</th><th>Latest reason / error</th></tr></thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id} className="click" onClick={() => onOpenCase(r.test_case_id)}>
                <td className="mono">{r.test_case_id}</td>
                <td>{r.kind}{r.kind === 'Bug' && r.filed_at ? ' 🎫' : ''}</td>
                <td>{badge(r.status)}</td>
                <td>{r.module}</td>
                <td>{r.name}</td>
                <td className="small">run #{r.first_run_id}<br />{fmt(r.first_seen_at)}</td>
                <td className="small">run #{r.last_run_id}<br />{fmt(r.last_seen_at)}</td>
                <td>{r.occurrences}</td>
                <td>{r.reopen_count || '—'}</td>
                <td className="small">{r.resolved_at ? <>run #{r.resolved_run_id}<br />{fmt(r.resolved_at)}</> : '—'}</td>
                <td className="small">{r.summary}</td>
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={11} className="empty">Nothing matches.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
