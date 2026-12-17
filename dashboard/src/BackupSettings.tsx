import { useEffect, useState } from 'react';
import { api, BackupPart, BackupSettings, BackupStatus } from './api';
import { NumberField } from './AutomationSettings';
import BackupGoogle from './BackupGoogle';

const PARTS: { key: Exclude<BackupPart, 'passwords'>; label: string; hint: string }[] = [
  { key: 'database', label: 'QA database', hint: 'Test cases and their change history, runs, bugs, blocked, bug & blocked history, user stories, test data, QA updates, settings' },
  { key: 'knowledge', label: 'Project knowledge', hint: 'Documents uploaded in the AI Terminal (BRD, RTM, templates)' },
  { key: 'screenshots', label: 'Run screenshots', hint: 'Evidence of failed / blocked cases in Run history and Bugs' },
  { key: 'exports', label: 'Export history', hint: 'Kept Test Case and RTM workbooks' },
  { key: 'aiChats', label: 'AI Terminal chats', hint: 'Conversations and the files attached to them' },
];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const mb = (n = 0) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** A folder path field that saves on the Save button. */
function FolderField({ value, placeholder, onSave }: { value: string; placeholder: string; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <div className="backup-folder">
      <input type="text" spellCheck={false} autoComplete="off" placeholder={placeholder} value={v} onChange={(e) => setV(e.target.value)} />
      <button className="btn small-btn" disabled={v.trim() === value} onClick={() => onSave(v)}>Save</button>
    </div>
  );
}

/** Settings → Backup: what goes into the zip, where it goes (local folder, copy folder, Google Drive), the schedule and the kept backups. */
export default function BackupSettingsPanel() {
  const [st, setSt] = useState<BackupStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => { api.backup().then(setSt).catch((e) => setMsg({ ok: false, text: e.message })); }, []);

  const save = async (patch: Partial<BackupSettings>, text = 'Saved.') => {
    setMsg(null);
    try { setSt(await api.saveBackupSettings(patch)); setMsg({ ok: true, text }); }
    catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
  };
  const runNow = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await api.runBackup();
      setSt(r.status);
      const up = r.status.settings.googleDir && !r.result.warnings.length ? ' Also saved to Google Drive (it uploads in the background).' : '';
      setMsg(r.result.warnings.length ? { ok: false, text: r.result.warnings.join(' ') } : { ok: true, text: `Backed up: ${r.result.file} (${mb(r.result.size)}).${up}` });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
      api.backup().then(setSt).catch(() => undefined);
    } finally { setBusy(false); }
  };

  if (!st) return msg ? <p className="small fail-text">{msg.text}</p> : <p className="muted">Loading…</p>;
  const s = st.settings;
  const include = (k: BackupPart, on: boolean) => save({ include: { ...s.include, [k]: on } });
  const nothing = !PARTS.some((p) => s.include[p.key]);
  const total = PARTS.reduce((n, p) => n + (s.include[p.key] ? st.sizes[p.key] ?? 0 : 0), 0);

  return (
    <div className="settings">
      <p className="muted">
        Saves the QA data in one .zip you can keep elsewhere. The code is in git and is not included; neither are .env, sign-in sessions or test results
        (they are recreated). The automatic snapshots in data/backups (newest 20, at startup and before runs) still run, but they sit next to the live database.
      </p>

      <div className="backup-now">
        <button className="btn primary" disabled={busy || st.running || nothing} onClick={runNow}>{busy || st.running ? 'Backing up…' : 'Back up now'}</button>
        <span className="muted small">
          {st.last
            ? <>Last backup: {when(st.last.at)} ({st.last.trigger}) — {st.last.ok ? <span style={{ color: 'var(--pass)' }}>OK</span> : <span className="fail-text">failed: {st.last.error}</span>}</>
            : 'No backup made yet.'}
          {st.nextRun && <><br />Next scheduled: {new Date(st.nextRun) <= new Date() ? 'within a minute' : when(st.nextRun)}</>}
        </span>
      </div>
      {!msg && st.last?.copyError && <p className="small fail-text">{st.last.copyError}</p>}
      {!msg && st.last?.googleError && <p className="small fail-text">{st.last.googleError}</p>}
      {msg && <p className="small" style={{ color: msg.ok ? 'var(--pass)' : 'var(--fail)' }}>{msg.text}</p>}

      <div className="bug-field">
        <div className="field-label">What to back up</div>
        {PARTS.map((p) => (
          <div key={p.key} className="backup-part">
            <label className="check">
              <input type="checkbox" checked={s.include[p.key]} onChange={(e) => include(p.key, e.target.checked)} /> {p.label}
              <span className="muted small">· {mb(st.sizes[p.key])}</span>
            </label>
            <p className="muted small">{p.hint}</p>
            {p.key === 'database' && s.include.database && (
              <label className="check backup-sub">
                <input type="checkbox" checked={s.include.passwords} onChange={(e) => include('passwords', e.target.checked)} /> Keep saved test-data passwords in the backup
              </label>
            )}
          </div>
        ))}
        {s.include.database && !s.include.passwords && <p className="muted small">Passwords saved in the Test data tab are blanked in the backup copy (the live data keeps them); type them again after a restore.</p>}
        {s.include.passwords && <p className="small fail-text">The zip will contain the test-data passwords in plain text. Keep it somewhere only you can open.</p>}
        <p className="muted small">About {mb(total)} before compression.</p>
      </div>

      <div className="bug-field">
        <div className="field-label">Local folder</div>
        <FolderField value={s.localDir} placeholder="C:\Users\you\Documents\Melon-QA-Backups" onSave={(v) => save({ localDir: v })} />
        <p className="muted small">Every backup is saved here. Best on another drive than the project (C: here, the project is on D:), or a USB drive. Created if missing.</p>
      </div>

      <div className="bug-field">
        <div className="field-label">Google Drive</div>
        <BackupGoogle st={st} onStatus={setSt} onMsg={setMsg} />
        <p className="muted small">This puts the QA data (client project data) in the cloud: use the Google account your company allows for project files.</p>
      </div>

      <div className="bug-field">
        <div className="field-label">Extra copy folder (optional)</div>
        <FolderField value={s.copyDir} placeholder="e.g. E:\Melon-QA-Backups on a USB drive — empty = no copy" onSave={(v) => save({ copyDir: v }, v.trim() ? 'Saved. The next backup is copied there too.' : 'Saved. No extra copy.')} />
        <p className="muted small">A second copy of each backup, e.g. on a USB or network drive.</p>
      </div>

      <div className="bug-field">
        <div className="field-label">Schedule</div>
        <div className="auto-nums">
          <label className="auto-num">
            <span>Back up</span>
            <select value={s.schedule} onChange={(e) => save({ schedule: e.target.value as BackupSettings['schedule'] })}>
              <option value="off">Off (by hand only)</option>
              <option value="daily">Every day</option>
              <option value="weekly">Every week</option>
            </select>
          </label>
          {s.schedule === 'weekly' && (
            <label className="auto-num">
              <span>on</span>
              <select value={s.weekday} onChange={(e) => save({ weekday: Number(e.target.value) })}>
                {DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
              </select>
            </label>
          )}
          {s.schedule !== 'off' && (
            <label className="auto-num">
              <span>at</span>
              <input type="time" className="backup-time" value={s.time} onChange={(e) => e.target.value && save({ time: e.target.value })} />
            </label>
          )}
          <NumberField label="Keep" value={s.keep} min={0} max={365} unit="newest backups (0 = all)" onSave={(n) => save({ keep: n })} />
        </div>
        <p className="muted small">
          Runs while the dashboard is running. If the laptop was off at that time, the backup runs as soon as the dashboard starts again.
          Older backups beyond “Keep” are removed from every backup folder, Google Drive included (only files named melon-qa-backup-….zip).
        </p>
      </div>

      <div className="bug-field">
        <div className="field-label">Backups in the local folder</div>
        {st.backups.length === 0 ? <p className="muted small">None yet.</p> : (
          <table className="backup-list">
            <thead><tr><th>File</th><th>Made</th><th>Size</th>{s.googleDir && <th>Drive</th>}{s.copyDir && <th>Copy</th>}<th /></tr></thead>
            <tbody>
              {st.backups.map((b) => (
                <tr key={b.name}>
                  <td>{b.name}</td><td>{when(b.createdAt)}</td><td>{mb(b.size)}</td>
                  {s.googleDir && <td>{b.inGoogle ? '✓' : '—'}</td>}
                  {s.copyDir && <td>{b.inCopy ? '✓' : '—'}</td>}
                  <td><a className="btn small-btn" href={api.backupUrl(b.name)} download>Download</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {st.googleOnly > 0 && <p className="muted small">{st.googleOnly} more backup(s) only in the Google Drive folder.</p>}
        <p className="muted small">To restore, see README-RESTORE.txt inside the zip (stop the dashboard, keep a copy of data, copy the zip's data folder in).</p>
      </div>
    </div>
  );
}
