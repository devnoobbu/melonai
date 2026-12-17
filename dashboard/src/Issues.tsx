import { Fragment, useEffect, useState } from 'react';
import { api, Bug, Issue, TestCase } from './api';
import { usePersisted } from './usePersisted';
import { BugCard, ticketMatch } from './Bugs';
import { BlockedRow, currentComment } from './Blocked';
import { statusLabel } from './status';

// The Bugs & Blocked tab: one table of every bug and blocked case. The open ones come from the latest results
// (failed = bug, blocked = blocked) and carry their history from the issue log; resolved / reclassified ones come
// from the log only. Clicking an open row unfolds its card (bug ticket, or result & comment) right under it.

type Kind = 'Bug' | 'Blocked';
interface Row { key: string; id: string; kind: Kind; status: string; module: string; name: string; reason: string; issue?: Issue; bug?: Bug; blocked?: TestCase }

const fmt = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : '—');
const badge = (s: string) => <span className={'badge s-' + s.toLowerCase().replace(/\s+/g, '-')}>{statusLabel(s)}</span>;
const num = (id: string) => Number(id.replace(/\D/g, '')) || 0;

export default function IssuesPage({ cases, refreshKey, onOpenCase, onChanged }: {
  cases: TestCase[]; refreshKey: unknown; onOpenCase: (id: string) => void; onChanged: () => void | Promise<void>;
}) {
  const [bugs, setBugs] = useState<Bug[] | null>(null);
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [q, setQ] = usePersisted('issues.q', '');
  const [kind, setKind] = usePersisted<'' | Kind>('issues.kind', '');
  const [status, setStatus] = usePersisted('issues.status', 'Open');
  const [moduleF, setModuleF] = usePersisted('issues.module', '');
  const [ticketF, setTicketF] = usePersisted('issues.ticket', '');
  const [checkF, setCheckF] = usePersisted('issues.checked', '');
  const [openKey, setOpenKey] = useState<string | null>(null);
  // A blocked case stays listed after you change it (e.g. to Passed) so you can see what you did; it drops off on reload.
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const load = () => Promise.all([
    api.bugs().then(setBugs).catch(() => setBugs([])),
    api.issues().then(setIssues).catch(() => setIssues([])),
  ]);
  useEffect(() => { load(); }, [refreshKey]);
  if (!bugs || !issues) return <p className="muted">Loading…</p>;

  const rows = new Map<string, Row>();
  for (const b of bugs) rows.set(`Bug:${b.id}`, { key: `Bug:${b.id}`, id: b.id, kind: 'Bug', status: 'Open', module: b.module, name: b.title, reason: b.observed || b.actual, bug: b });
  for (const c of cases.filter((x) => x.last_status === 'Blocked' || touched.has(x.id))) {
    rows.set(`Blocked:${c.id}`, { key: `Blocked:${c.id}`, id: c.id, kind: 'Blocked', status: 'Open', module: c.module, name: c.name, reason: currentComment(c), blocked: c });
  }
  for (const i of issues) {
    const key = `${i.kind}:${i.test_case_id}`;
    const current = rows.get(key);
    if (current && i.status === 'Open') { current.issue = i; current.name = i.name ?? current.name; continue; } // the open item gets its history
    const k = current || i.status !== 'Open' ? `${key}:${i.id}` : key;
    rows.set(k, { key: k, id: i.test_case_id, kind: i.kind, status: i.status, module: i.module ?? '', name: i.name ?? '', reason: i.summary, issue: i });
  }

  const all = [...rows.values()];
  const needle = q.trim().toLowerCase();
  const shown = all.filter((r) => (!kind || r.kind === kind) && (!status || r.status === status) && (!moduleF || r.module === moduleF)
    && (!ticketF || (!!r.bug && ticketMatch(r.bug, ticketF)))
    && (!checkF || (!!r.blocked && (checkF === 'checked') === !!r.blocked.reviewed))
    && (!needle || `${r.id} ${r.name} ${r.reason} ${r.bug?.jiraKey ?? ''}`.toLowerCase().includes(needle)))
    .sort((a, b) => Number(b.status === 'Open') - Number(a.status === 'Open') || num(a.id) - num(b.id) || a.kind.localeCompare(b.kind));
  const count = (k: Kind, s: string) => all.filter((r) => r.kind === k && r.status === s).length;
  const n = (x: number, word: string) => `${x} ${word}${x === 1 ? '' : 's'}`;
  const refreshAll = async () => { await onChanged(); await load(); };

  return (
    <div>
      <div className="filters">
        <input placeholder="Search by test case ID, name, reason or Jira key…" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={kind} onChange={(e) => setKind(e.target.value as '' | Kind)}>
          <option value="">Bugs &amp; blocked</option><option value="Bug">Bugs</option><option value="Blocked">Blocked</option>
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Any status</option><option>Open</option><option>Resolved</option><option>Reclassified</option>
        </select>
        <select value={moduleF} onChange={(e) => setModuleF(e.target.value)}>
          <option value="">All modules</option>
          {[...new Set(all.map((r) => r.module).filter(Boolean))].sort().map((m) => <option key={m}>{m}</option>)}
        </select>
        <select value={ticketF} onChange={(e) => setTicketF(e.target.value)} title="Bugs only">
          <option value="">Any ticket</option>
          <option value="pending">Ticket not created</option>
          <option value="created">Ticket created</option>
          <option value="jira">Linked to a Jira ticket</option>
          <option value="nojira">Not linked to Jira</option>
        </select>
        <select value={checkF} onChange={(e) => setCheckF(e.target.value)} title="Blocked only">
          <option value="">Checked &amp; not checked</option>
          <option value="unchecked">Not checked yet</option>
          <option value="checked">Checked</option>
        </select>
        <span className="muted">
          {n(count('Bug', 'Open'), 'open bug')} · {count('Blocked', 'Open')} blocked · {count('Bug', 'Resolved') + count('Blocked', 'Resolved')} resolved · {count('Bug', 'Reclassified')} reclassified · {shown.length} shown
        </span>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Case</th><th>Type</th><th>Status</th><th>Module</th><th>Test case</th><th>First seen</th><th>Last seen</th><th>Runs</th><th>Reopened</th><th>Resolved</th><th>Latest reason / error</th></tr></thead>
          <tbody>
            {shown.map((r) => {
              const i = r.issue;
              const unfolds = !!(r.bug || r.blocked);
              const open = openKey === r.key;
              return (
                <Fragment key={r.key}>
                  <tr className={'click' + (open ? ' on' : '')} onClick={() => (unfolds ? setOpenKey(open ? null : r.key) : onOpenCase(r.id))}
                    title={unfolds ? (open ? 'Fold' : 'Unfold the card') : 'Open test case'}>
                    <td className="mono">{unfolds && <span className="muted">{open ? '▾ ' : '▸ '}</span>}{r.id}</td>
                    <td>
                      <span className={'badge ' + (r.kind === 'Bug' ? 's-failed' : 's-blocked')}>{r.kind}</span>
                      {(r.bug?.filed || (r.kind === 'Bug' && i?.filed_at)) && ' 🎫'}
                      {r.blocked?.reviewed && <span title="Checked"> ✓</span>}
                    </td>
                    <td>{badge(r.status)}</td>
                    <td>{r.module}</td>
                    <td>{r.name}</td>
                    <td className="small">{i ? <>run #{i.first_run_id}<br />{fmt(i.first_seen_at)}</> : r.bug ? <>run #{r.bug.runId}<br />{fmt(r.bug.foundAt)}</> : '—'}</td>
                    <td className="small">{i ? <>run #{i.last_run_id}<br />{fmt(i.last_seen_at)}</> : '—'}</td>
                    <td>{i?.occurrences ?? '—'}</td>
                    <td>{i?.reopen_count || '—'}</td>
                    <td className="small">{i?.resolved_at ? <>run #{i.resolved_run_id}<br />{fmt(i.resolved_at)}</> : '—'}</td>
                    <td className="small">{r.reason}</td>
                  </tr>
                  {open && (
                    <tr className="issue-card-row">
                      <td colSpan={11}>
                        {r.bug && <BugCard bug={r.bug} open onToggle={() => setOpenKey(null)} onChange={refreshAll} />}
                        {r.blocked && <BlockedRow c={r.blocked} onOpen={() => onOpenCase(r.id)} onSaved={async (id) => { setTouched((t) => new Set(t).add(id)); await refreshAll(); }} />}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {!shown.length && <tr><td colSpan={11} className="empty">Nothing matches.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
