import fs from 'node:fs';
import path from 'node:path';
import { db, onOpen, projectRoot } from './db';

// User Access Management (UAM) track. UAM-001, UAM-002, ... are test cases that check the roles of the app under test work as
// intended: what each role can see and do, role assignment rules, combined roles, SoD and sign-in per role. They are kept
// apart from the Test cases tab (own table, own tab, ID prefix UAM). Every edit is kept in uam_changes, which is
// append-only like the other histories.
// Automation: tests/uam/*.spec.ts (Playwright project "uam"), test titles start with the case ID. Runs started from the
// Access tab are runs.track = 'uam' (Access run #n = runs.reg_no) with their results in the shared results table; they
// never touch the SIT statuses, Bugs / Blocked or the Test Report.

type Row = Record<string, any>;
export class UamError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

/** Editable fields (column -> label shown in the dashboard and the history). */
export const UAM_FIELDS: Record<string, string> = {
  area: 'Area',
  role: 'Role / roles',
  name: 'Test case name',
  description: 'Description',
  preconditions: 'Pre-conditions',
  test_data: 'Test data',
  steps: 'Test steps',
  expected: 'Expected result',
  priority: 'Priority',
  requirement_ids: 'Requirement IDs',
  notes: 'Notes / comments',
  status: 'Status',
};

export const UAM_STATUSES = ['Draft', 'Ready', 'Needs update'];

onOpen(() => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS uam_cases (
    id TEXT PRIMARY KEY,
    area TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    preconditions TEXT NOT NULL DEFAULT '',
    test_data TEXT NOT NULL DEFAULT '',
    steps TEXT NOT NULL DEFAULT '',
    expected TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL DEFAULT 'Medium',
    requirement_ids TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'Draft',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS uam_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, case_id TEXT NOT NULL, field TEXT NOT NULL,
    old_value TEXT, new_value TEXT, reason TEXT NOT NULL DEFAULT '', at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_uam_changes ON uam_changes (case_id, id);
  CREATE TRIGGER IF NOT EXISTS uam_changes_no_delete BEFORE DELETE ON uam_changes BEGIN SELECT RAISE(ABORT, 'uam_changes is a permanent history'); END;
  CREATE TRIGGER IF NOT EXISTS uam_changes_no_update BEFORE UPDATE ON uam_changes BEGIN SELECT RAISE(ABORT, 'uam_changes is append-only'); END;
  `);
});

const ID = /^UAM-\d+$/;
const now = () => new Date().toISOString();
const idNo = (col: string) => `CAST(SUBSTR(${col}, 5) AS INTEGER)`;

const clean = (fields: unknown) => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries((fields ?? {}) as Record<string, unknown>)) {
    if (!(k in UAM_FIELDS)) throw new UamError(`Unknown field "${k}". Editable: ${Object.keys(UAM_FIELDS).join(', ')}`);
    out[k] = String(v ?? '').replace(/\r\n/g, '\n');
  }
  if (out.status !== undefined && !UAM_STATUSES.includes(out.status)) throw new UamError(`Status must be one of: ${UAM_STATUSES.join(', ')}`);
  return out;
};

export const listCases = () => db.prepare(`SELECT * FROM uam_cases ORDER BY ${idNo('id')}`).all() as Row[];

export function getCase(id: string) {
  const c = db.prepare('SELECT * FROM uam_cases WHERE id = ?').get(id) as Row | undefined;
  if (!c) throw new UamError(`${id} not found`, 404);
  return c;
}

const nextId = () => {
  const r = db.prepare(`SELECT MAX(${idNo('id')}) AS n FROM uam_cases`).get() as Row;
  return `UAM-${String((r.n ?? 0) + 1).padStart(3, '0')}`;
};

export function createCase(fields: unknown, reason: unknown, wantedId?: unknown) {
  const f = clean(fields);
  if (!f.name?.trim()) throw new UamError('A test case name is required');
  const id = wantedId ? String(wantedId).trim().toUpperCase() : nextId();
  if (!ID.test(id)) throw new UamError('ID must look like UAM-001');
  if (db.prepare('SELECT 1 FROM uam_cases WHERE id = ?').get(id)) throw new UamError(`${id} already exists`, 409);
  const at = now();
  const keys = Object.keys(UAM_FIELDS);
  db.prepare(`INSERT INTO uam_cases (id, ${keys.join(', ')}, created_at, updated_at) VALUES (?, ${keys.map(() => '?').join(', ')}, ?, ?)`)
    .run(id, ...keys.map((k) => f[k] ?? (k === 'priority' ? 'Medium' : k === 'status' ? 'Draft' : '')), at, at);
  db.prepare('INSERT INTO uam_changes (case_id, field, old_value, new_value, reason, at) VALUES (?, ?, NULL, ?, ?, ?)')
    .run(id, 'created', f.name, String(reason ?? '').trim(), at);
  return { id };
}

/** Change some fields; each changed field is logged with its old and new text and the reason. */
export function updateCase(id: string, fields: unknown, reason: unknown) {
  const cur = getCase(id);
  const changes = Object.entries(clean(fields)).filter(([k, v]) => String(cur[k] ?? '') !== v);
  if (!changes.length) return { changed: [] as string[] };
  if (changes.some(([k, v]) => k === 'name' && !v.trim())) throw new UamError('The test case name cannot be empty');
  const at = now();
  db.prepare(`UPDATE uam_cases SET ${changes.map(([k]) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...changes.map(([, v]) => v), at, id);
  const log = db.prepare('INSERT INTO uam_changes (case_id, field, old_value, new_value, reason, at) VALUES (?, ?, ?, ?, ?, ?)');
  for (const [k, v] of changes) log.run(id, UAM_FIELDS[k], String(cur[k] ?? ''), v, String(reason ?? '').trim(), at);
  return { changed: changes.map(([k]) => k) };
}

export const caseChanges = (id: string) =>
  db.prepare('SELECT field, old_value, new_value, reason, at FROM uam_changes WHERE case_id = ? ORDER BY id DESC').all(id);

// ---- automation and runs ----

const specDir = () => path.join(projectRoot(), 'tests', 'uam');
const TITLE = /\btest(?:\.\w+)?\(\s*['"`](UAM-\d+)\b/g;

/** Cases with a test in tests/uam/ whose title starts with their ID. */
export function automatedIds(): Set<string> {
  const ids = new Set<string>();
  if (!fs.existsSync(specDir())) return ids;
  for (const f of fs.readdirSync(specDir())) {
    if (f.endsWith('.spec.ts')) for (const m of fs.readFileSync(path.join(specDir(), f), 'utf8').matchAll(TITLE)) ids.add(m[1]);
  }
  return ids;
}

// The latest Access run of a case; a "Not Run" of a stopped run says nothing about the case and is skipped.
const LATEST = (col: string) => `(SELECT MAX(x.run_id) FROM results x JOIN runs xu ON xu.id = x.run_id
  WHERE x.test_case_id = ${col} AND xu.track = 'uam' AND NOT (x.status = 'Not Run' AND xu.status = 'cancelled'))`;
const RUN_COUNTS = `(SELECT COUNT(*) FROM results WHERE run_id=u.id) AS total,
  (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status='Passed') AS passed,
  (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status='Failed') AS failed,
  (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status IN ('Blocked','Skipped')) AS blocked,
  (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status='Not Run') AS not_run`;

/** Every case with its automation flag and latest result, plus the Access runs (newest first). */
export function overview() {
  const auto = automatedIds();
  const cases = (db.prepare(`
    SELECT c.*, r.run_id, ru.reg_no AS run_no, ru.started_at AS run_at, r.status AS last_status, r.error AS last_error, r.duration_ms, r.screenshot
    FROM uam_cases c
    LEFT JOIN results r ON r.test_case_id = c.id AND r.run_id = ${LATEST('c.id')}
    LEFT JOIN runs ru ON ru.id = r.run_id
    ORDER BY ${idNo('c.id')}`).all() as Row[]).map((c) => ({ ...c, automated: auto.has(c.id) }));
  const runs = db.prepare(`SELECT u.id, u.reg_no AS run_no, u.started_at, u.finished_at, u.status, u.scope, u.headed, u.error, ${RUN_COUNTS}
    FROM runs u WHERE u.track = 'uam' ORDER BY u.id DESC LIMIT 100`).all();
  return { cases, runs, statuses: UAM_STATUSES, automated: cases.filter((c) => c.automated).length };
}

/** The cases a run takes: ids (automated ones only), or every automated case. */
export function pick(body: any): { ids: string[]; scope: string } {
  const auto = automatedIds();
  const known = new Set(listCases().map((c) => c.id as string));
  if (Array.isArray(body?.ids) && body.ids.length) {
    const ids = body.ids.map((x: unknown) => String(x).toUpperCase()).filter((id: string) => auto.has(id) && known.has(id));
    if (!ids.length) throw new UamError('None of the selected cases has automation yet', 409);
    return { ids, scope: ids.length === 1 ? ids[0] : `${ids.length} selected` };
  }
  const ids = listCases().map((c) => c.id as string).filter((id) => auto.has(id));
  if (!ids.length) throw new UamError('No access management case has automation yet', 409);
  return { ids, scope: 'All automated' };
}

/** One Access run with the result of each case. */
export function runReport(runId: number) {
  const run = db.prepare(`SELECT id, reg_no AS run_no, started_at, finished_at, status, scope, headed, error FROM runs WHERE id = ? AND track = 'uam'`).get(runId) as Row | undefined;
  if (!run) throw new UamError('Access run not found', 404);
  const results = db.prepare(`SELECT r.test_case_id AS id, c.name, c.area, r.status, r.error, r.duration_ms, r.screenshot
    FROM results r LEFT JOIN uam_cases c ON c.id = r.test_case_id WHERE r.run_id = ? ORDER BY ${idNo('r.test_case_id')}`).all(runId);
  return { run, results };
}
