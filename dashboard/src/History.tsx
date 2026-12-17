import { useEffect, useState } from 'react';
import { api, TimelineItem } from './api';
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
