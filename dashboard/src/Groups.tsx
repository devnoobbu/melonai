import { useEffect, useRef, useState } from 'react';
import { api, CaseGroup, TestCase } from './api';

/**
 * Groups drawer: create, rename and delete groups (e.g. "Sprint 1"), and put the selected test cases in / out of them.
 * A case can be in several groups. Deleting a group only removes the grouping; the test cases stay.
 */
export default function GroupsDrawer({ groups, cases, selected, onChanged, onClose }: {
  groups: CaseGroup[]; cases: TestCase[]; selected: string[]; onChanged: () => void | Promise<void>; onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<{ id: number; name: string } | null>(null);
  const [deleting, setDeleting] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await fn(); await onChanged(); return true; } catch (e) { setError((e as Error).message); return false; } finally { setBusy(false); }
  };
  const create = () => act(async () => {
    const g = await api.createGroup(name);
    if (selected.length) await api.assignGroups(selected, [g.id]);
    setName('');
  });

  // How many of the selected cases are already in each group: all = ticked, some = half-ticked.
  const picked = cases.filter((c) => selected.includes(c.id));
  const inGroup = (g: CaseGroup) => picked.filter((c) => c.group_ids.includes(g.id)).length;
  const toggle = (g: CaseGroup) => act(() => api.assignGroups(selected, [g.id], inGroup(g) === picked.length));

  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer groups-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h3>🏷 Test case groups</h3><button className="icon" onClick={onClose}>✕</button></div>
        <p className="muted small">
          {selected.length
            ? <>Tick a group to put the <b>{selected.length}</b> selected test case(s) in it, untick to take them out. A case can be in several groups.</>
            : 'Select test cases in the list (checkboxes) to put them in a group. Groups are used to pick what Export results downloads.'}
        </p>

        <form className="group-new" onSubmit={(e) => { e.preventDefault(); if (name.trim()) create(); }}>
          <input placeholder='New group name, e.g. "Sprint 1"' autoComplete="off" data-lpignore="true" data-1p-ignore="true" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
          <button className="btn primary" disabled={busy || !name.trim()}>{selected.length ? `Create + add ${selected.length}` : 'Create group'}</button>
        </form>
        {error && <div className="error-bar">{error}</div>}

        {!groups.length && <p className="note">No groups yet.</p>}
        <ul className="group-list">
          {groups.map((g) => {
            const n = inGroup(g);
            return (
              <li key={g.id}>
                {selected.length > 0 && (
                  <TriCheck checked={n > 0 && n === picked.length} mixed={n > 0 && n < picked.length} disabled={busy} onChange={() => toggle(g)}
                    title={n === picked.length ? 'Take the selected cases out of this group' : 'Add the selected cases to this group'} />
                )}
                {editing?.id === g.id ? (
                  <form className="group-rename" onSubmit={async (e) => { e.preventDefault(); if (await act(() => api.renameGroup(g.id, editing.name))) setEditing(null); }}>
                    <input autoFocus autoComplete="off" data-lpignore="true" data-1p-ignore="true" value={editing.name} maxLength={80} onChange={(e) => setEditing({ id: g.id, name: e.target.value })} />
                    <button className="btn" disabled={busy || !editing.name.trim()}>Save</button>
                    <button type="button" className="btn" onClick={() => setEditing(null)}>Cancel</button>
                  </form>
                ) : (
                  <>
                    <span className="group-name">{g.name}</span>
                    <span className="badge">{g.count} case{g.count === 1 ? '' : 's'}</span>
                    {selected.length > 0 && n > 0 && <span className="muted small">{n} of {picked.length} selected in it</span>}
                    <span className="group-tools">
                      {deleting === g.id ? (
                        <>
                          <span className="small">Delete the group? Its {g.count} case(s) stay.</span>
                          <button className="btn danger" disabled={busy} onClick={() => act(() => api.deleteGroup(g.id)).then(() => setDeleting(null))}>Delete</button>
                          <button className="btn" onClick={() => setDeleting(null)}>Cancel</button>
                        </>
                      ) : (
                        <>
                          <button className="icon" title="Rename" onClick={() => setEditing({ id: g.id, name: g.name })}>✏</button>
                          <button className="icon" title="Delete the group (the test cases are kept)" onClick={() => setDeleting(g.id)}>🗑</button>
                        </>
                      )}
                    </span>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      </aside>
    </div>
  );
}

/** Checkbox with a third "some of them" state. */
export function TriCheck({ checked, mixed, ...rest }: { checked: boolean; mixed?: boolean; disabled?: boolean; title?: string; onChange: () => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = !!mixed; }, [mixed]);
  return <input ref={ref} type="checkbox" checked={checked} {...rest} />;
}

/** Small name tags of a case's groups. */
export function GroupTags({ ids, groups }: { ids: number[]; groups: CaseGroup[] }) {
  const names = groups.filter((g) => ids.includes(g.id));
  if (!names.length) return null;
  return <span className="group-tags">{names.map((g) => <span key={g.id} className="group-tag">{g.name}</span>)}</span>;
}
