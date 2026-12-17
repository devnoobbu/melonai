import fs from 'node:fs';
import path from 'node:path';

// Settings → Backup → Google Drive through Google Drive for Desktop: the tester installs Google's Drive app and signs in
// there; it shows My Drive as a drive letter (G:\My Drive by default) and uploads whatever is saved in it. The dashboard
// only saves the backup zip into a folder there, so it never needs a Google sign-in, app registration or token of its own.

export const GOOGLE_FOLDER = 'Melon-QA-Backups';

/** The "My Drive" folder of Google Drive for Desktop, or '' when it is not there (not installed, not signed in, not running). */
export function findMyDrive() {
  for (const letter of 'GHIJKLMNOPQRSTUVWXYZDEF') {
    for (const name of ['My Drive', 'Meine Ablage', 'Mi unidad']) {
      const p = `${letter}:\\${name}`;
      try { if (fs.statSync(p).isDirectory()) return p; } catch { /* not there */ }
    }
  }
  return '';
}

/** Google Drive for Desktop is installed (even when it is not signed in or not running). */
export function driveAppInstalled() {
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean) as string[];
  return roots.some((r) => fs.existsSync(path.join(r, 'Google', 'Drive File Stream')));
}

export const DRIVE_DOWNLOAD = 'https://www.google.com/drive/download/';
