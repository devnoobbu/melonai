import fs from 'node:fs';
import path from 'node:path';
import { db, dataDir, onOpen } from './db';

// History of the Test Case workbooks (Export results -> Test Case): every downloaded file is kept as it was generated,
// so an earlier export can be downloaded again exactly as it was sent, even after the results have moved on.
onOpen(() => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS case_exports (
    id INTEGER PRIMARY KEY AUTOINCREMENT, file_name TEXT NOT NULL, group_names TEXT NOT NULL DEFAULT '',
    cases INTEGER NOT NULL DEFAULT 0, counts TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
  );
  `);
});

const dir = () => path.join(dataDir(), 'case-exports');
const fileOf = (id: number) => path.join(dir(), `${id}.xlsx`);
type Row = Record<string, any>;

export class CaseExportError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

/** Keep a generated workbook. counts = cases per Status column value (Passed, Failed, Blocked, Not Started). */
export function saveCaseExport(buffer: Buffer, fileName: string, groupNames: string, cases: number, counts: Record<string, number>) {
  fs.mkdirSync(dir(), { recursive: true });
  const { lastInsertRowid } = db.prepare('INSERT INTO case_exports (file_name, group_names, cases, counts, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(fileName, groupNames, cases, JSON.stringify(counts), new Date().toISOString());
  fs.writeFileSync(fileOf(Number(lastInsertRowid)), buffer);
}

/** Every kept export, newest first. */
export function listCaseExports() {
  return (db.prepare('SELECT * FROM case_exports ORDER BY id DESC').all() as Row[])
    .filter((r) => fs.existsSync(fileOf(r.id)))
    .map((r) => ({ ...r, counts: JSON.parse(r.counts) as Record<string, number> }));
}

export function caseExportFile(id: number) {
  const r = db.prepare('SELECT file_name FROM case_exports WHERE id = ?').get(id) as Row | undefined;
  if (!r || !fs.existsSync(fileOf(id))) throw new CaseExportError('This export is no longer available', 404);
  return { buffer: fs.readFileSync(fileOf(id)), fileName: String(r.file_name) };
}
