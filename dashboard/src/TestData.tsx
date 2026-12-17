import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, TestDataInput, TestDataItem } from './api';
import { usePersisted } from './usePersisted';
import { confirmDialog } from './Dialog';

// What the three text boxes mean for each kind of data (labels, examples and the hidden field).
const KINDS: Record<string, { icon: string; label: string; value: string; secret?: string; ex: [string, string, string] }> = {
  Accounts: { icon: '👤', label: 'Role / who', value: 'Username or email', secret: 'Password', ex: ['Admin', 'qa.admin@company.com', 'Full access; signs in with SSO'] },
  Environments: { icon: '🌐', label: 'Environment', value: 'URL', secret: 'Access key / password (optional)', ex: ['UAT', 'https://app-uat.example.com', 'Ask DevOps before running destructive tests here'] },
  'Input formats': { icon: '🔤', label: 'Field', value: 'Format / example', ex: ['Phone number', '+63 9XX XXX XXXX', 'Mobile only, no landlines'] },
  'Sample values': { icon: '📦', label: 'What', value: 'Value(s)', ex: ['Company names', 'Acme Holdings Inc., Northwind Power Corp.', 'Any valid name works'] },
  Other: { icon: '📝', label: 'Name', value: 'Value', secret: 'Secret value (optional)', ex: ['Ticket prefix', 'PROJ-', ''] },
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

function Value({ name, value, env }: { name: string; value: string; env: string }) {
  return (
    <div className="td-row">
      <div className="td-text">
        <span className="td-key">{name}{env && <span className="mono muted" title="The automation gets it as this environment variable"> · {env}</span>}</span>
        <span className="mono td-val">{value}</span>
      </div>
      <CopyButton title={`Copy ${name.toLowerCase()}`} get={() => value} />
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
      {(d.value || d.env) && <Value name={k.value} value={d.value} env={d.env} />}
      {(d.secret || d.secret_env) && <Value name={k.secret ?? 'Secret value'} value={d.secret} env={d.secret_env} />}
      {d.notes && <p className="muted small td-notes">{d.notes}</p>}
    </article>
  );
}

function Editor({ item, category, categories, onSaved, onClose }: {
  item: TestDataItem | null; category: string; categories: string[]; onSaved: () => void; onClose: () => void;
}) {
  const [f, setF] = useState<TestDataInput>({
    category: item?.category ?? category, label: item?.label ?? '', value: item?.value ?? '', secret: item?.secret ?? '',
    env: item?.env ?? '', secret_env: item?.secret_env ?? '', notes: item?.notes ?? '',
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const k = kind(f.category);

  const save = async () => {
    setBusy(true); setErr(null);
    try {
      if (item) await api.updateTestData(item.id, f); else await api.createTestData(f);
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
          <label className="field">
            <div className="field-label">Automation variable (optional)</div>
            <input className="mono" value={f.env} onChange={(e) => setF({ ...f, env: e.target.value.toUpperCase() })} placeholder="e.g. BASE_URL: the tests read it as process.env.BASE_URL" />
          </label>
          {(k.secret || item?.secret) && (
            <>
              <label className="field">
                <div className="field-label">{k.secret ?? 'Secret value'}</div>
                <input autoComplete="off" value={f.secret} onChange={(e) => setF({ ...f, secret: e.target.value })} placeholder="Optional. Saved as typed, visible on this page" />
              </label>
              <label className="field">
                <div className="field-label">Its automation variable (optional)</div>
                <input className="mono" value={f.secret_env} onChange={(e) => setF({ ...f, secret_env: e.target.value.toUpperCase() })} placeholder="e.g. TEST_PASSWORD" />
              </label>
            </>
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

/** Optional reference data for testing: accounts, environments, input formats. The Melon Chat reads it before inventing data. */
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
    if (!(await confirmDialog({ title: `Delete "${d.label}" from ${d.category}?`, confirmLabel: 'Delete', danger: true }))) return;
    try { await api.deleteTestData(d.id); await load(); } catch (e) { setErr((e as Error).message); }
  };

  return (
    <>
      <p className="note small">
        Keep the accounts, environments and input formats you want the tests to use. The Melon Chat checks this page before it
        makes up test data, and picks its own for anything that is not here. An item with an automation variable is what the
        automation runs with, e.g. <span className="mono">BASE_URL</span>, <span className="mono">TEST_USERNAME</span> /{' '}
        <span className="mono">TEST_PASSWORD</span>. Everything is saved in this project's database as typed, passwords included.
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
