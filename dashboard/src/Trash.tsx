import { useCallback, useEffect, useState } from 'react';
import { api, TrashedCase } from './api';

const fmtTime = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : '—');

/** Deleted test cases with the reason. Nothing is erased: restoring brings the case back with its ID and history. */
export default function TrashPage({ onChanged }: { onChanged: () => void | Promise<void> }) {
  const [items, setItems] = useState<TrashedCase[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => api.trash().then(setItems).catch((e) => setErr((e as Error).message)), []);
  useEffect(() => { load(); }, [load]);

  const restore = async (id: string) => {
    setBusy(id); setErr(null);
    try { await api.restoreCase(id); await load(); await onChanged(); } catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  };

  return (
    <>
      <p className="muted small">
        Deleted test cases are kept here with the reason. They are left out of the test case list, runs, reports and the exported results.
        Their IDs are never reused or renumbered, and restoring a case brings back its full history.
      </p>
      {err && <div className="error-bar">{err}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>ID</th><th>Module / feature</th><th>Test case</th><th>Reason</th><th>Deleted</th><th></th></tr></thead>
          <tbody>
            {items.map((t) => (
              <tr key={t.id}>
                <td className="mono">{t.id}</td>
                <td><div>{t.module}</div><div className="muted small">{t.feature}</div></td>
                <td>{t.name}</td>
                <td className="pre">{t.reason}</td>
                <td className="muted small">{fmtTime(t.deleted_at)}</td>
                <td><button className="btn" disabled={busy === t.id} onClick={() => restore(t.id)}>Restore</button></td>
              </tr>
            ))}
            {!items.length && <tr><td colSpan={6} className="empty">The trash is empty.</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}
