import { useEffect } from 'react';
import { api, BackupStatus } from './api';

/**
 * Settings → Backup → Google Drive through Google Drive for Desktop: install + sign in to Google's app once, then one click
 * here. Backups are saved into My Drive\Melon-QA-Backups and Google's app uploads them.
 */
export default function BackupGoogle({ st, onStatus, onMsg }: {
  st: BackupStatus; onStatus: (s: BackupStatus) => void; onMsg: (m: { ok: boolean; text: string } | null) => void;
}) {
  const g = st.google;
  const dir = st.settings.googleDir;

  // Installing / signing in happens outside the dashboard: look again whenever the tester comes back to this window.
  useEffect(() => {
    if (dir && g.available) return;
    const recheck = () => api.backup().then(onStatus).catch(() => undefined);
    window.addEventListener('focus', recheck);
    return () => window.removeEventListener('focus', recheck);
  }, [dir, g.available]);

  const use = async (value: string, text: string) => {
    try { onStatus(await api.saveBackupSettings({ googleDir: value })); onMsg({ ok: true, text }); }
    catch (e) { onMsg({ ok: false, text: (e as Error).message }); }
  };
  const recheck = async () => onStatus(await api.backup());

  if (dir) return (
    <>
      <p className="small">
        {g.available
          ? <><span style={{ color: 'var(--pass)' }}>● On</span> — each backup is saved to <b>{dir}</b> and Google Drive uploads it.</>
          : <><span className="fail-text">● Google Drive is not available</span> — open Google Drive for Desktop (taskbar icon) and make sure you are signed in.</>}
        {g.count > 0 && <> · {g.count} backup(s) there</>}
      </p>
      <p className="muted small">The Google Drive icon in the taskbar shows the upload progress. Online: drive.google.com → My Drive → {dir.split(/[\\/]/).pop()}.</p>
      <button className="btn small-btn" onClick={() => use('', 'Google Drive copy turned off. Backups already there stay.')}>Turn off</button>
    </>
  );

  if (g.myDrive) return (
    <>
      <div className="backup-now">
        <button className="btn google-btn" onClick={() => use('use', 'Google Drive is on. The next backup is saved there too.')}>
          <span className="google-g" aria-hidden>G</span>Back up to Google Drive
        </button>
        <span className="muted small">Saves each backup into <b>{g.suggested}</b>.</span>
      </div>
      <p className="muted small">Google Drive for Desktop is signed in on this laptop; it uploads the files by itself.</p>
    </>
  );

  return (
    <>
      <ol className="backup-steps small">
        {g.installed
          ? <li>Google Drive for Desktop is installed but not signed in: open it from the Start menu and <b>sign in with your Google account</b>.</li>
          : <>
              <li><a href={g.download} target="_blank" rel="noreferrer">Download Google Drive for Desktop</a> and install it.</li>
              <li>Open it and <b>sign in with your Google account</b> (the normal Google sign-in).</li>
            </>}
        <li>Come back here: a “Back up to Google Drive” button appears.</li>
      </ol>
      <button className="btn small-btn" onClick={recheck}>Check again</button>
    </>
  );
}
