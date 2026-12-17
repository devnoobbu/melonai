import * as XLSX from 'xlsx';
import path from 'node:path';
import fs from 'node:fs';
import { db, projectRoot } from './db';
import { backupDb, recordCaseChange } from './history';

// Workbooks in projects/<slug>/test-cases/ seed that project's empty database once.
const dirOf = () => path.join(projectRoot(), 'test-cases');
const SHEET = 'Test Case';

/** Workbook column header -> test_cases column. Actual Result, Status, Executed By and Execution Date are results, not imported. */
const COLUMNS: [header: string, field: string][] = [
  ['Test Case ID', 'id'],
  ['Module', 'module'],
  ['Feature/Sub-Module', 'feature'],
  ['Test Case name', 'name'],
  ['Description', 'description'],
  ['Pre-conditions', 'preconditions'],
  ['Environment Details / Platform / App Version', 'environment'],
  ['Test Data', 'test_data'],
  ['Test Steps', 'steps'],
  ['Expected Result', 'expected'],
  ['Defect ID (s)', 'defect_ids'],
  ['Requirements ID (s)', 'requirement_ids'],
  ['Priority', 'priority'],
  ['Notes/Comments', 'notes'],
];
const FIELDS = COLUMNS.map(([, f]) => f).filter((f) => f !== 'id');
const PRIORITIES = ['High', 'Medium', 'Low'];

type Sheet = Record<string, unknown>[];
type Case = Record<string, string>;

function workbookRows(): Sheet {
  if (!fs.existsSync(dirOf())) return [];
  const files = fs.readdirSync(dirOf()).filter((f) => f.endsWith('.xlsx') && !f.startsWith('~$'));
  return files.flatMap((file) => {
    const wb = XLSX.readFile(path.join(dirOf(), file));
    const sheet = wb.Sheets[SHEET] ?? wb.Sheets[wb.SheetNames[1]];
    return XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' })
      .filter((r) => /^TC-\d+$/.test(String(r['Test Case ID']).trim()));
  });
}

/**
 * One-way, add-only import from test-cases/*.xlsx (sheet "Test Case"). The dashboard is the source of truth: a case that
 * already exists here (trashed ones included) is never touched, so edits made in the dashboard are never overwritten.
 * Returns the IDs that were added.
 */
export function importTestCases(): string[] {
  const insert = db.prepare(`
    INSERT INTO test_cases (id, module, feature, name, description, preconditions, environment, test_data, steps, expected,
      priority, requirement_ids, defect_ids, notes, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING`);
  const added: string[] = [];
  const at = new Date().toISOString();
  db.exec('BEGIN');
  try {
    for (const r of workbookRows()) {
      const s = (k: string) => String(r[k] ?? '');
      const id = s('Test Case ID').trim();
      const res = insert.run(id, s('Module'), s('Feature/Sub-Module'), s('Test Case name'), s('Description'), s('Pre-conditions'),
        s('Environment Details / Platform / App Version'), s('Test Data'), s('Test Steps'), s('Expected Result'), s('Priority'),
        s('Requirements ID (s)'), s('Defect ID (s)'), s('Notes/Comments'), at);
      if (res.changes) added.push(id);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return added;
}

/** Once: fill Environment and Defect IDs (skipped by the first import) from the workbook, only where still empty. */
export function backfillWorkbookColumns() {
  if (db.prepare(`SELECT value FROM meta WHERE key='workbook_columns_backfilled'`).get()) return;
  const fill = db.prepare(`UPDATE test_cases SET environment = CASE WHEN environment = '' THEN ? ELSE environment END,
    defect_ids = CASE WHEN defect_ids = '' THEN ? ELSE defect_ids END WHERE id = ?`);
  for (const r of workbookRows()) {
    fill.run(String(r['Environment Details / Platform / App Version'] ?? ''), String(r['Defect ID (s)'] ?? ''), String(r['Test Case ID']).trim());
  }
  db.prepare(`INSERT INTO meta (key, value) VALUES ('workbook_columns_backfilled', ?)`).run(new Date().toISOString());
}

/** The uploaded file is not in the team's workbook format. Nothing was imported; `problems` says what to fix. */
export class ImportError extends Error {
  constructor(public problems: string[]) { super('The file was not imported: ' + problems[0]); }
}

const norm = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Read and check every row of an uploaded workbook. Throws ImportError (listing every problem) unless the whole file is valid. */
function parseUpload(buf: Buffer): (Case & { row: string })[] {
  let wb: XLSX.WorkBook;
  try { wb = XLSX.read(buf, { type: 'buffer' }); } catch { throw new ImportError(['The file is not a readable Excel workbook (.xlsx).']); }
  const sheetName = wb.SheetNames.find((n) => norm(n) === norm(SHEET));
  if (!sheetName) throw new ImportError([`No "${SHEET}" sheet. Sheets found: ${wb.SheetNames.join(', ') || 'none'}.`]);

  const grid = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheetName], { header: 1, defval: '', raw: false, blankrows: true });
  const header = (grid[0] ?? []).map(norm);
  const col: Record<string, number> = {};
  const missing = COLUMNS.filter(([h, f]) => (col[f] = header.indexOf(norm(h))) < 0).map(([h]) => `"${h}"`);
  if (missing.length) throw new ImportError([`The "${sheetName}" sheet is missing column(s) ${missing.join(', ')} in row 1.`]);

  const problems: string[] = [];
  const seen = new Map<string, number>();
  const cases: (Case & { row: string })[] = [];
  grid.slice(1).forEach((cells, i) => {
    const n = i + 2; // Excel row number
    const c: Case = Object.fromEntries(COLUMNS.map(([, f]) => [f, String(cells[col[f]] ?? '').replace(/\r\n/g, '\n')]));
    if (!Object.values(c).some((v) => v.trim())) return; // empty (styled filler) row
    const bad = (msg: string) => problems.push(`Row ${n}: ${msg}`);
    c.id = c.id.trim().toUpperCase();
    if (!/^TC-\d+$/.test(c.id)) bad(c.id ? `Test Case ID "${c.id}" must look like TC-123.` : 'Test Case ID is empty.');
    else if (seen.has(c.id)) bad(`${c.id} is also on row ${seen.get(c.id)}.`);
    else seen.set(c.id, n);
    if (!c.name.trim()) bad('Test Case name is empty.');
    if (!c.module.trim()) bad('Module is empty.');
    const p = PRIORITIES.find((x) => norm(x) === norm(c.priority));
    if (c.priority.trim() && !p) bad(`Priority "${c.priority.trim()}" must be ${PRIORITIES.join(', ')}.`);
    c.priority = p ?? 'Medium';
    cases.push({ ...c, row: String(n) });
  });
  if (!cases.length && !problems.length) problems.push(`The "${sheetName}" sheet has no test case rows.`);
  if (problems.length) throw new ImportError(problems);
  return cases;
}

export interface ImportPreview {
  fileName: string;
  added: { id: string; module: string; name: string }[];
  skipped: { id: string; name: string; reason: string }[];
  dryRun: boolean;
}

/**
 * Add-only import of an uploaded workbook in the team's layout (sheet "Test Case", same columns as test-cases/*.xlsx).
 * All or nothing: one invalid row cancels the whole file. Cases whose ID is already in the dashboard (trashed ones
 * included) are skipped and never changed. dryRun only reports what would happen.
 */
export function importUpload(buf: Buffer, fileName: string, dryRun: boolean): ImportPreview {
  const cases = parseUpload(buf);
  const existing = db.prepare(`SELECT t.*, (x.test_case_id IS NOT NULL) AS trashed FROM test_cases t
    LEFT JOIN trashed_cases x ON x.test_case_id = t.id WHERE t.id = ?`);
  const out: ImportPreview = { fileName, added: [], skipped: [], dryRun };
  const fresh: Case[] = [];
  for (const c of cases) {
    const cur = existing.get(c.id) as Record<string, any> | undefined;
    if (!cur) { fresh.push(c); out.added.push({ id: c.id, module: c.module, name: c.name }); continue; }
    const same = FIELDS.every((f) => String(cur[f] ?? '').trim() === c[f].trim());
    out.skipped.push({
      id: c.id, name: c.name,
      reason: (cur.trashed ? 'In the Trash' : 'Already in the dashboard') + (same ? '' : ` with different text ("${cur.name}"); the dashboard version is kept`),
    });
  }
  if (dryRun || !fresh.length) return out;

  backupDb('import');
  const insert = db.prepare(`INSERT INTO test_cases (id, ${FIELDS.join(', ')}, updated_at)
    VALUES (?, ${FIELDS.map(() => '?').join(', ')}, ?)`);
  const at = new Date().toISOString();
  db.exec('BEGIN');
  try {
    for (const c of fresh) {
      insert.run(c.id, ...FIELDS.map((f) => c[f]), at);
      recordCaseChange(c.id, 'created', '', `Reason: Imported from "${fileName}"`, at);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return out;
}
