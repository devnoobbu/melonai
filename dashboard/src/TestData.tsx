import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, TestDataInput, TestDataItem } from './api';
import { usePersisted } from './usePersisted';

// What the three text boxes mean for each kind of data (labels, examples and the hidden field).
const KINDS: Record<string, { icon: string; label: string; value: string; secret?: string; ex: [string, string, string] }> = {
  Accounts: { icon: '👤', label: 'Role / who', value: 'Username or email', secret: 'Password', ex: ['Admin', 'qa.admin@company.com', 'Full access; signs in with SSO'] },
  Environments: { icon: '🌐', label: 'Environment', value: 'URL', secret: 'Access key / password (optional)', ex: ['UAT', 'https://app-uat.example.com', 'Ask DevOps before running destructive tests here'] },
  'Input formats': { icon: '🔤', label: 'Field', value: 'Format / example', ex: ['Phone number', '+63 9XX XXX XXXX', 'Mobile only, no landlines'] },
  'Sample values': { icon: '📦', label: 'What', value: 'Value(s)', ex: ['Company names', 'Acme Holdings Inc., Northwind Power Corp.', 'Any valid name works'] },
  Other: { icon: '📝', label: 'Name', value: 'Value', secret: 'Hidden value (optional)', ex: ['Ticket prefix', 'PROJ-', ''] },
};
const kind = (c: string) => KINDS[c] ?? KINDS.Other;

function CopyButton({ get, title }: { get: () => Promise<string> | string; title: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(await get());
    setDone(true);
    setTimeout(() => setDone(false), 1200);
  };
  return <button className="icon" title={title} onClick={copy}>{done ? '✓' : '⧉'}</button>;
}

function Secret({ id, name }: { id: number; name: string }) {
  const [shown, setShown] = useState<string | null>(null);
  return (
    <div className="td-row">
      <div className="td-text"><span className="td-key">{name}</span><span className="mono td-val">{shown ?? '••••••••'}</span></div>
      <button className="icon" title={shown === null ? 'Show' : 'Hide'} onClick={async () => setShown(shown === null ? await api.testDataSecret(id) : null)}>{shown === null ? '👁' : '🙈'}</button>
      <CopyButton title={`Copy ${name.toLowerCase()}`} get={() => api.testDataSecret(id)} />
    </div>
  );
}

function Item({ d, onEdit, onDelete }: { d: TestDataItem; onEdit: () => void; onDelete: () => void }) {
  const k = kind(d.category);
  return (
    <article className="td-card">
      <div className="td-head">
        <strong>{d.label}</strong>
        <span className="td-tools">
          <button className="icon" title="Edit" onClick={onEdit}>✏️</button>
          <button className="icon" title="Delete" onClick={onDelete}>🗑️</button>
        </span>
      </div>
      {d.value && (
        <div className="td-row">
          <div className="td-text"><span className="td-key">{k.value}</span><span className="mono td-val">{d.value}</span></div>
          <CopyButton title={`Copy ${k.value.toLowerCase()}`} get={() => d.value} />
        </div>
      )}
      {d.hasSecret && <Secret id={d.id} name={k.secret ?? 'Hidden value'} />}
      {d.notes && <p className="muted small td-notes">{d.notes}</p>}
    </article>
  );
}

function Editor({ item, category, categories, onSaved, onClose }: {
  item: TestDataItem | null; category: string; categories: string[]; onSaved: () => void; onClose: () => void;
}) {
  const [f, setF] = useState<TestDataInput>({ category: item?.category ?? category, label: item?.label ?? '', value: item?.value ?? '', notes: item?.notes ?? '' });
  const [secret, setSecret] = useState(''); // empty on an existing item = keep the stored one
  const [removeSecret, setRemoveSecret] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const k = kind(f.category);

  const save = async () => {
    setBusy(true); setErr(null);
    try {
      const body: TestDataInput = { ...f };
      if (secret) body.secret = secret;
      else if (removeSecret || (!item && !k.secret)) body.secret = '';
      if (item) await api.updateTestData(item.id, body); else await api.createTestData(body);
      onSaved();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h3>{item ? 'Edit test data' : 'Add test data'}</h3><button className="icon" onClick={onClose}>✕</button></div>
        <div className="case-editor">
          <div className="field">
            <div className="field-label">Kind</div>
            <div className="td-chips">
              {categories.map((c) => (
                <button key={c} className={'chip' + (f.category === c ? ' on' : '')} onClick={() => setF({ ...f, category: c })}>{kind(c).icon} {c}</button>
              ))}
            </div>
          </div>
          <label className="field">
            <div className="field-label">{k.label} *</div>
            <input autoFocus value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} placeholder={`e.g. ${k.ex[0]}`} />
          </label>
          <label className="field">
            <div className="field-label">{k.value}</div>
            <input value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} placeholder={`e.g. ${k.ex[1]}`} />
          </label>
          {(k.secret || item?.hasSecret) && (
            <label className="field">
              <div className="field-label">{k.secret ?? 'Hidden value'}</div>
              <input type="password" autoComplete="new-password" value={secret} disabled={removeSecret} onChange={(e) => setSecret(e.target.value)}
                placeholder={item?.hasSecret ? 'Saved (leave empty to keep it)' : 'Optional, stays hidden until you click 👁'} />
              {item?.hasSecret && (
                <span className="check small"><input type="checkbox" checked={removeSecret} onChange={(e) => { setRemoveSecret(e.target.checked); setSecret(''); }} /> Remove the saved one</span>
              )}
            </label>
          )}
          <label className="field">
            <div className="field-label">Notes (when or how to use it)</div>
            <textarea rows={3} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} placeholder={k.ex[2] ? `e.g. ${k.ex[2]}` : ''} />
          </label>
          {err && <div className="error-bar">{err}</div>}
          <div className="editor-btns">
            <button className="btn primary" disabled={busy || !f.label.trim()} onClick={save}>{busy ? 'Saving…' : item ? 'Save' : 'Add'}</button>
            <button className="btn" disabled={busy} onClick={onClose}>Cancel</button>
          </div>
        </div>
      </aside>
    </div>
  );
}

/** Optional reference data for testing: accounts, environments, input formats. The AI Terminal reads it before inventing data. */
export default function TestDataPage() {
  const [categories, setCategories] = useState<string[]>([]);
  const [items, setItems] = useState<TestDataItem[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = usePersisted('testdata.q', '');
  const [cat, setCat] = usePersisted('testdata.category', '');
  const [editing, setEditing] = useState<TestDataItem | 'new' | null>(null);

  const load = useCallback(() => api.testData().then((r) => { setCategories(r.categories); setItems(r.items); setErr(null); })
    .catch((e) => setErr((e as Error).message)), []);
  useEffect(() => { load(); }, [load]);

  const needle = q.trim().toLowerCase();
  const shown = useMemo(() => items.filter((d) => (!cat || d.category === cat)
    && (!needle || `${d.label} ${d.value} ${d.notes}`.toLowerCase().includes(needle))), [items, cat, needle]);
  const groups = (cat ? [cat] : categories).map((c) => ({ c, list: shown.filter((d) => d.category === c) }))
    .filter((g) => g.list.length || (!needle && cat));

  const remove = async (d: TestDataItem) => {
    if (!confirm(`Delete "${d.label}" from ${d.category}?`)) return;
    try { await api.deleteTestData(d.id); await load(); } catch (e) { setErr((e as Error).message); }
  };

  return (
    <>
      <p className="note small">
        Optional. Keep the accounts, environments and input formats you want the tests to use. The AI Terminal checks this page
        before it makes up test data, and picks its own for anything that is not here. The automation still signs in with the
        accounts in <span className="mono">.env</span>.
      </p>
      <div className="filters">
        <input placeholder="Search test data…" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="td-chips">
          <button className={'chip' + (!cat ? ' on' : '')} onClick={() => setCat('')}>All ({items.length})</button>
          {categories.map((c) => (
            <button key={c} className={'chip' + (cat === c ? ' on' : '')} onClick={() => setCat(c)}>
              {kind(c).icon} {c} ({items.filter((d) => d.category === c).length})
            </button>
          ))}
        </div>
        <button className="btn primary" onClick={() => setEditing('new')}>＋ Add</button>
      </div>
      {err && <div className="error-bar">{err}</div>}

      {groups.map(({ c, list }) => (
        <section key={c} className="td-group">
          <h4>{kind(c).icon} {c}</h4>
          {list.length ? (
            <div className="td-grid">
              {list.map((d) => <Item key={d.id} d={d} onEdit={() => setEditing(d)} onDelete={() => remove(d)} />)}
            </div>
          ) : <p className="muted small">Nothing here yet. The AI chooses its own {c.toLowerCase()} when it needs them.</p>}
        </section>
      ))}
      {!groups.length && <p className="empty">{needle ? 'Nothing matches your search.' : 'No test data yet. Click ＋ Add to keep some.'}</p>}

      {editing && (
        <Editor item={editing === 'new' ? null : editing} category={cat || categories[0] || 'Other'} categories={categories}
          onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />
      )}
    </>
  );
}
