import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { db, dataDir, currentProject, withProject } from './db';
import { aiDir } from './knowledge';
import { listProjects, projectDir } from './projects';
import { findMyDrive, driveAppInstalled, GOOGLE_FOLDER, DRIVE_DOWNLOAD } from './google-drive';

// Settings → Backup: one .zip of the QA data, made by hand or on a schedule, saved in a local folder, optionally copied to a
// second folder (USB drive...) and into My Drive of Google Drive for Desktop, which uploads it (google-drive.ts).
// Separate from the automatic snapshots in data/backups (history.ts), which stay next to the live database.

export type BackupPart = 'database' | 'knowledge' | 'screenshots' | 'exports' | 'aiChats' | 'passwords';
export interface BackupSettings {
  localDir: string;
  copyDir: string;                        // second folder that gets a copy; empty = none
  googleDir: string;                      // folder in My Drive (Google Drive for Desktop); empty = no Google Drive copy
  include: Record<BackupPart, boolean>;
  schedule: 'off' | 'daily' | 'weekly';
  time: string;                           // HH:MM, local time
  weekday: number;                        // 0 = Sunday (weekly only)
  keep: number;                           // newest backups kept per folder; 0 = keep all
}
interface BackupState {
  lastAt?: string; lastOk?: boolean; lastFile?: string; lastError?: string; lastTrigger?: string; copyError?: string; googleError?: string;
  lastScheduledAt?: string; scheduleSince?: string;
}

const REPO_ROOT = path.resolve(__dirname, '..');
const SETTINGS_KEY = 'backup_settings';
const STATE_KEY = 'backup_state';
// Backups of every project can share a folder: the file name carries the project, and pruning only counts its own.
const fileRe = () => new RegExp(`^melon-${currentProject()}-backup-\\d{4}-\\d{2}-\\d{2}_\\d{6}\\.zip$`);
const DEFAULTS: BackupSettings = {
  localDir: path.join(os.homedir(), 'Documents', 'Melon-QA-Backups'), copyDir: '', googleDir: '',
  include: { database: true, knowledge: true, screenshots: true, exports: true, aiChats: false, passwords: false },
  schedule: 'off', time: '18:00', weekday: 5, keep: 14,
};

// Folders of each part, with the path they get inside the zip (the same layout as the project, so a restore is a copy).
// Paths are the current project's; inside the zip they are relative to its folder (projects/<slug>/).
type FolderPart = Exclude<BackupPart, 'database' | 'passwords'>;
const folders = (): Record<FolderPart, { dir: string; as: string }[]> => ({
  knowledge: [{ dir: path.join(aiDir(), 'context'), as: 'data/ai-terminal/context' }],
  screenshots: [{ dir: path.join(dataDir(), 'artifacts'), as: 'data/artifacts' }],
  exports: [{ dir: path.join(dataDir(), 'case-exports'), as: 'data/case-exports' }, { dir: path.join(dataDir(), 'rtm-exports'), as: 'data/rtm-exports' }],
  aiChats: [{ dir: path.join(aiDir(), 'conversations'), as: 'data/ai-terminal/conversations' }],
});
const FOLDER_PARTS: FolderPart[] = ['knowledge', 'screenshots', 'exports', 'aiChats'];

export class BackupError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

const readMeta = <T>(key: string, def: T): T => {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  try { return row ? JSON.parse(row.value) : def; } catch { return def; }
};
const writeMeta = (key: string, value: unknown) => db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
const state = () => readMeta<BackupState>(STATE_KEY, {});
const setState = (patch: Partial<BackupState>) => writeMeta(STATE_KEY, { ...state(), ...patch });

export function backupSettings(): BackupSettings {
  const s = readMeta<Partial<BackupSettings>>(SETTINGS_KEY, {});
  return { ...DEFAULTS, ...s, include: { ...DEFAULTS.include, ...(s.include ?? {}) } };
}

const isInside = (child: string, parent: string) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
function checkDir(dir: string, label: string) {
  if (!path.isAbsolute(dir)) throw new BackupError(`${label} must be a full path, e.g. C:\\Users\\you\\Documents\\Melon-QA-Backups`);
  if (isInside(path.resolve(dir), REPO_ROOT)) throw new BackupError(`${label} must be outside the project folder (${REPO_ROOT})`);
}

export function saveBackupSettings(patch: Partial<BackupSettings>): BackupSettings {
  const cur = backupSettings();
  const next: BackupSettings = { ...cur, include: { ...cur.include } };
  if (patch.localDir !== undefined) { const d = String(patch.localDir).trim(); checkDir(d, 'The local folder'); next.localDir = d; }
  if (patch.copyDir !== undefined) { const d = String(patch.copyDir).trim(); if (d) checkDir(d, 'The copy folder'); next.copyDir = d; }
  if (patch.googleDir !== undefined) {
    // "use" = the Melon-QA-Backups folder in the My Drive found on this laptop; '' = stop the Google Drive copy.
    const d = String(patch.googleDir).trim() === 'use' ? (findMyDrive() && path.join(findMyDrive(), GOOGLE_FOLDER)) : String(patch.googleDir).trim();
    if (String(patch.googleDir).trim() === 'use' && !d) throw new BackupError('Google Drive for Desktop was not found. Install it and sign in first.');
    if (d) checkDir(d, 'The Google Drive folder');
    next.googleDir = d;
  }
  if (patch.include) for (const k of Object.keys(DEFAULTS.include) as BackupPart[]) if (patch.include[k] !== undefined) next.include[k] = !!patch.include[k];
  if (patch.schedule !== undefined) next.schedule = (['off', 'daily', 'weekly'] as const).find((x) => x === patch.schedule) ?? cur.schedule;
  if (patch.time !== undefined) { if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(patch.time))) throw new BackupError('Time must be HH:MM'); next.time = String(patch.time); }
  if (patch.weekday !== undefined) next.weekday = Math.min(6, Math.max(0, Math.round(Number(patch.weekday)) || 0));
  if (patch.keep !== undefined) next.keep = Math.min(365, Math.max(0, Math.round(Number(patch.keep)) || 0));
  writeMeta(SETTINGS_KEY, next);
  // A new schedule starts from now: switching it on at 20:00 with a time of 18:00 does not back up at once.
  if (next.schedule !== cur.schedule || next.time !== cur.time || next.weekday !== cur.weekday) setState({ scheduleSince: new Date().toISOString() });
  return next;
}

// ---- Schedule ----

/** The latest scheduled moment at or before `at`, or null when the schedule is off. */
function lastSlot(s: BackupSettings, at: Date): Date | null {
  if (s.schedule === 'off') return null;
  const [h, m] = s.time.split(':').map(Number);
  const d = new Date(at); d.setHours(h, m, 0, 0);
  if (s.schedule === 'daily') { if (d > at) d.setDate(d.getDate() - 1); return d; }
  d.setDate(d.getDate() - ((d.getDay() - s.weekday + 7) % 7));
  if (d > at) d.setDate(d.getDate() - 7);
  return d;
}

/** When the next scheduled backup runs (a slot missed while the laptop was off runs as soon as the server is up). */
function nextRun(s: BackupSettings, st: BackupState, at = new Date()): Date | null {
  const slot = lastSlot(s, at);
  if (!slot) return null;
  const since = st.scheduleSince ? new Date(st.scheduleSince) : new Date(0);
  const done = st.lastScheduledAt && new Date(st.lastScheduledAt) >= slot;
  if (!done && slot >= since) return slot;
  const n = new Date(slot); n.setDate(n.getDate() + (s.schedule === 'daily' ? 1 : 7));
  return n;
}

export function startBackupScheduler() {
  // Every project has its own schedule; one backup runs at a time, so a project that is due waits for the next tick.
  const tick = () => {
    for (const p of listProjects()) {
      if (running) return;
      try {
        withProject(p.slug, () => {
          const due = nextRun(backupSettings(), state());
          if (!due || due > new Date()) return;
          setState({ lastScheduledAt: new Date().toISOString() }); // one attempt per slot, even when it fails
          runBackup('scheduled').catch((e) => console.warn(`Scheduled backup of ${p.slug} failed:`, (e as Error).message));
        });
      } catch (e) { console.warn(`Backup schedule of ${p.slug}:`, (e as Error).message); }
    }
  };
  setTimeout(tick, 30_000);
  setInterval(tick, 60_000);
}

// ---- Making a backup ----

async function filesIn(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    let items: fs.Dirent[];
    try { items = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      const p = path.join(d, it.name);
      if (it.isDirectory()) await walk(p); else if (it.isFile()) out.push(p);
    }
  };
  await walk(dir);
  return out.sort();
}

const deflate = promisify(zlib.deflateRaw);
type Entry = { name: string; file?: string; data?: Buffer };

function dosDateTime(t: Date) {
  return {
    time: (t.getHours() << 11) | (t.getMinutes() << 5) | Math.floor(t.getSeconds() / 2),
    date: (Math.max(0, t.getFullYear() - 1980) << 9) | ((t.getMonth() + 1) << 5) | t.getDate(),
  };
}

/** A plain .zip (deflate, UTF-8 names) that Windows Explorer opens. No new dependency for it. */
async function writeZip(file: string, entries: Entry[]) {
  if (entries.length > 0xffff) throw new BackupError('Too many files for one backup (over 65,535). Untick some parts.');
  const fh = await fsp.open(file, 'w');
  const central: Buffer[] = [];
  let offset = 0;
  try {
    for (const e of entries) {
      const raw = e.data ?? await fsp.readFile(e.file!);
      const mtime = e.file ? (await fsp.stat(e.file)).mtime : new Date();
      const packed = await deflate(raw);
      const stored = packed.length >= raw.length; // screenshots are already compressed
      const body = stored ? raw : packed;
      const crc = zlib.crc32(raw) >>> 0;
      const name = Buffer.from(e.name, 'utf8');
      const { time, date } = dosDateTime(mtime);
      if (offset + 30 + name.length + body.length > 0xffffffff) throw new BackupError('The backup would be over 4 GB. Untick some parts.');

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
      local.writeUInt16LE(stored ? 0 : 8, 8); local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12);
      local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(raw.length, 22);
      local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
      await fh.write(local); await fh.write(name); await fh.write(body);

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8);
      cd.writeUInt16LE(stored ? 0 : 8, 10); cd.writeUInt16LE(time, 12); cd.writeUInt16LE(date, 14);
      cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(body.length, 20); cd.writeUInt32LE(raw.length, 24);
      cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42);
      central.push(cd, name);
      offset += 30 + name.length + body.length;
    }
    const dir = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
    await fh.write(dir); await fh.write(end);
  } finally {
    await fh.close();
  }
}

const RESTORE = `Melon QA dashboard backup
=========================

This zip has the same layout as the project's folder (projects\\<project> in the Melon QA folder).

To restore:
1. Stop the dashboard (QA API, AI Terminal and supervisor) so nothing writes to data/ while you copy.
2. Keep a copy of the current data folder first (e.g. rename data to data-before-restore).
3. Unzip this file and copy its "data" folder into the project's folder, replacing the files it contains.
4. Start the dashboard again and check Test cases, Run history and Bug & blocked history.

Saved test-data passwords are only inside if "Test-data passwords" was ticked (see manifest.json);
otherwise type them again in the Test data tab after a restore.
`;

let running: Promise<unknown> | null = null;

/** Makes one backup now. trigger = 'manual' (Back up now) or 'scheduled'. */
export async function runBackup(trigger: 'manual' | 'scheduled') {
  if (running) throw new BackupError('A backup is already running', 409);
  const job = makeBackup(trigger);
  running = job;
  try { return await job; } finally { running = null; }
}

async function makeBackup(trigger: string) {
  const s = backupSettings();
  const parts = (Object.keys(s.include) as BackupPart[]).filter((k) => s.include[k] && k !== 'passwords');
  const startedAt = new Date();
  let tmp = '';
  try {
    checkDir(s.localDir, 'The local folder');
    if (!parts.length) throw new BackupError('Nothing is ticked under “What to back up”.');
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'melon-qa-backup-'));
    const entries: Entry[] = [];

    if (s.include.database) {
      // A consistent copy of the live database, then (unless asked) the saved test-data passwords are blanked in the copy.
      const copy = path.join(tmp, 'dashboard.db');
      db.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
      if (!s.include.passwords) {
        const c = new DatabaseSync(copy);
        try { c.exec("UPDATE test_data SET secret = ''"); c.exec('VACUUM'); } catch { /* no test_data table yet */ } finally { c.close(); }
      }
      entries.push({ name: 'data/dashboard.db', file: copy });
    }
    const counts: Record<string, number> = {};
    for (const part of parts) {
      if (part === 'database' || part === 'passwords') continue;
      for (const f of folders()[part as FolderPart]) {
        const files = await filesIn(f.dir);
        counts[part] = (counts[part] ?? 0) + files.length;
        for (const file of files) entries.push({ name: `${f.as}/${path.relative(f.dir, file).split(path.sep).join('/')}`, file });
      }
    }
    const manifest = {
      createdAt: startedAt.toISOString(), trigger, parts, testDataPasswords: s.include.database && s.include.passwords,
      files: counts, source: projectDir(currentProject()), host: os.hostname(),
    };
    entries.push({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) }, { name: 'README-RESTORE.txt', data: Buffer.from(RESTORE.replace(/\n/g, '\r\n')) });

    const p2 = (n: number) => String(n).padStart(2, '0');
    const t = startedAt;
    const name = `melon-${currentProject()}-backup-${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())}_${p2(t.getHours())}${p2(t.getMinutes())}${p2(t.getSeconds())}.zip`;
    await fsp.mkdir(s.localDir, { recursive: true });
    const target = path.join(s.localDir, name);
    await writeZip(`${target}.partial`, entries);
    await fsp.rename(`${target}.partial`, target);
    await prune(s.localDir, s.keep);

    const copyTo = async (dir: string) => { await fsp.mkdir(dir, { recursive: true }); await fsp.copyFile(target, path.join(dir, name)); await prune(dir, s.keep); };
    let copyError = '';
    if (s.copyDir) await copyTo(s.copyDir).catch((e) => { copyError = `Saved locally, but the copy to ${s.copyDir} failed: ${(e as Error).message}`; });
    let googleError = '';
    if (s.googleDir) {
      // Google Drive for Desktop must be running and signed in, or its drive letter is not there.
      if (!fs.existsSync(path.parse(s.googleDir).root) || !fs.existsSync(path.dirname(s.googleDir))) googleError = 'Saved locally, but Google Drive is not available: open Google Drive for Desktop and sign in, then back up again.';
      else await copyTo(s.googleDir).catch((e) => { googleError = `Saved locally, but the Google Drive copy failed: ${(e as Error).message}`; });
    }
    setState({ lastAt: startedAt.toISOString(), lastOk: true, lastFile: name, lastError: '', lastTrigger: trigger, copyError, googleError });
    return { file: name, size: (await fsp.stat(target)).size, warnings: [copyError, googleError].filter(Boolean) };
  } catch (e) {
    setState({ lastAt: startedAt.toISOString(), lastOk: false, lastFile: '', lastError: (e as Error).message, lastTrigger: trigger, copyError: '', googleError: '' });
    throw e instanceof BackupError ? e : new BackupError((e as Error).message, 500);
  } finally {
    if (tmp) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Keeps the newest `keep` backups made by this feature in a folder (other files there are never touched). */
async function prune(dir: string, keep: number) {
  if (!keep) return;
  const files = (await fsp.readdir(dir)).filter((f) => fileRe().test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) await fsp.unlink(path.join(dir, f)).catch(() => undefined);
}

// ---- Status for the Settings panel ----

async function sizeOf(dirs: string[]) {
  let n = 0;
  for (const d of dirs) for (const f of await filesIn(d)) n += (await fsp.stat(f).catch(() => ({ size: 0 }))).size;
  return n;
}

async function listDir(dir: string) {
  if (!dir) return [];
  try {
    const names = (await fsp.readdir(dir)).filter((f) => fileRe().test(f)).sort().reverse();
    return await Promise.all(names.map(async (name) => {
      const st = await fsp.stat(path.join(dir, name));
      return { name, size: st.size, createdAt: st.mtime.toISOString() };
    }));
  } catch { return []; }
}

export async function backupStatus() {
  const s = backupSettings();
  const st = state();
  const myDrive = findMyDrive();
  const [local, copy, cloud] = await Promise.all([listDir(s.localDir), listDir(s.copyDir), listDir(s.googleDir)]);
  const inCopy = new Set(copy.map((b) => b.name));
  const inGoogle = new Set(cloud.map((b) => b.name));
  const dbSize = fs.existsSync(path.join(dataDir(), 'dashboard.db')) ? fs.statSync(path.join(dataDir(), 'dashboard.db')).size : 0;
  const sizes: Partial<Record<BackupPart, number>> = { database: dbSize };
  for (const k of FOLDER_PARTS) sizes[k] = await sizeOf(folders()[k].map((f) => f.dir));
  const next = nextRun(s, st);
  return {
    settings: s, sizes, running: !!running, nextRun: next ? next.toISOString() : null,
    last: st.lastAt ? { at: st.lastAt, ok: !!st.lastOk, file: st.lastFile ?? '', error: st.lastError ?? '', trigger: st.lastTrigger ?? '', copyError: st.copyError ?? '', googleError: st.googleError ?? '' } : null,
    backups: local.map((b) => ({ ...b, inCopy: inCopy.has(b.name), inGoogle: inGoogle.has(b.name) })),
    googleOnly: cloud.filter((b) => !local.some((l) => l.name === b.name)).length,
    google: {
      installed: !!myDrive || driveAppInstalled(), myDrive, suggested: myDrive ? path.join(myDrive, GOOGLE_FOLDER) : '',
      available: !!s.googleDir && fs.existsSync(path.dirname(s.googleDir)), count: cloud.length, download: DRIVE_DOWNLOAD,
    },
  };
}

/** Full path of a backup in the local folder, for download. */
export function backupFile(name: string) {
  if (!fileRe().test(name)) throw new BackupError('Unknown backup', 404);
  const file = path.join(backupSettings().localDir, name);
  if (!fs.existsSync(file)) throw new BackupError('This backup is no longer in the local folder', 404);
  return file;
}
