import fs from 'node:fs';
import path from 'node:path';
import { db, dataDir, onOpen } from './db';

// History of the RTM workbooks (Export results -> RTM): every downloaded file is kept as it was generated,
// so an earlier RTM can be downloaded again exactly as it was sent, even after the results have moved on.
onOpen(() => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS rtm_exports (
    id INTEGER PRIMARY KEY AUTOINCREMENT, file_name TEXT NOT NULL, template_name TEXT NOT NULL DEFAULT '',
    mapped INTEGER NOT NULL DEFAULT 0, cases INTEGER NOT NULL DEFAULT 0, levels TEXT NOT NULL DEFAULT '{}',
    worded INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
  );
  `);
});

const dir = () => path.join(dataDir(), 'rtm-exports');
const fileOf = (id: number) => path.join(dir(), `${id}.xlsx`);
type Row = Record<string, any>;

export class RtmExportError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export interface RtmExportInfo { templateName: string; mapped: number; cases: number; levels: Record<string, number>; worded: boolean }

/** Keep a generated RTM. levels = requirement rows per Compliance Level (Met, Partially Met, Not Met, Not tested). */
export function saveRtmExport(buffer: Buffer, fileName: string, info: RtmExportInfo) {
  fs.mkdirSync(dir(), { recursive: true });
  const { lastInsertRowid } = db.prepare('INSERT INTO rtm_exports (file_name, template_name, mapped, cases, levels, worded, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(fileName, info.templateName, info.mapped, info.cases, JSON.stringify(info.levels), info.worded ? 1 : 0, new Date().toISOString());
  fs.writeFileSync(fileOf(Number(lastInsertRowid)), buffer);
}

/** Every kept RTM, newest first. */
export function listRtmExports() {
  return (db.prepare('SELECT * FROM rtm_exports ORDER BY id DESC').all() as Row[])
    .filter((r) => fs.existsSync(fileOf(r.id)))
    .map((r) => ({ ...r, worded: !!r.worded, levels: JSON.parse(r.levels) as Record<string, number> }));
}

export function rtmExportFile(id: number) {
  const r = db.prepare('SELECT file_name FROM rtm_exports WHERE id = ?').get(id) as Row | undefined;
  if (!r || !fs.existsSync(fileOf(id))) throw new RtmExportError('This export is no longer available', 404);
  return { buffer: fs.readFileSync(fileOf(id)), fileName: String(r.file_name) };
}
