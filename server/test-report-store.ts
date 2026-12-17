import { db, onOpen } from './db';

// Locked Test Reports (Export results -> Test Report -> Generate & lock). One report per local date: generating it saves a
// snapshot of that moment (every case's status, the module counts, the defect list, the texts) and closes its period, so
// the next report covers what happens after it (generated at 5:00 PM -> 5:01 PM belongs to the next day's report).
// A locked report is never recalculated or changed: test_reports is append-only. A wording mistake is fixed with a
// correction (reason required), kept next to it in test_report_corrections, also append-only; the newest one is shown.
onOpen(() => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS test_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    report_date TEXT NOT NULL UNIQUE,  -- local YYYY-MM-DD
    period_from TEXT NOT NULL,         -- ISO time of the previous report's lock ('' = the start of testing)
    period_to TEXT NOT NULL,           -- ISO time of this lock
    snapshot TEXT NOT NULL             -- JSON Snapshot
  );
  CREATE TABLE IF NOT EXISTS test_report_corrections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    report_id INTEGER NOT NULL,
    at TEXT NOT NULL,
    reason TEXT NOT NULL,
    texts TEXT NOT NULL                -- JSON { summary, bottlenecks }
  );
  CREATE TABLE IF NOT EXISTS test_report_date_corrections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    report_id INTEGER NOT NULL,
    at TEXT NOT NULL,
    reason TEXT NOT NULL,
    from_date TEXT NOT NULL,           -- the date shown before this correction
    report_date TEXT NOT NULL          -- local YYYY-MM-DD the report is filed under from now on
  );
  CREATE TABLE IF NOT EXISTS test_report_defect_additions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    report_id INTEGER NOT NULL,
    at TEXT NOT NULL,
    reason TEXT NOT NULL,
    defects TEXT NOT NULL              -- JSON SnapDefect[]: Jira tickets added to the Defect Summary after the lock
  );
  CREATE TRIGGER IF NOT EXISTS test_report_defect_additions_no_delete BEFORE DELETE ON test_report_defect_additions BEGIN SELECT RAISE(ABORT, 'test_report_defect_additions is a permanent history'); END;
  CREATE TRIGGER IF NOT EXISTS test_report_defect_additions_no_update BEFORE UPDATE ON test_report_defect_additions BEGIN SELECT RAISE(ABORT, 'test_report_defect_additions is a permanent history'); END;
  CREATE TRIGGER IF NOT EXISTS test_report_date_corrections_no_delete BEFORE DELETE ON test_report_date_corrections BEGIN SELECT RAISE(ABORT, 'test_report_date_corrections is a permanent history'); END;
  CREATE TRIGGER IF NOT EXISTS test_report_date_corrections_no_update BEFORE UPDATE ON test_report_date_corrections BEGIN SELECT RAISE(ABORT, 'test_report_date_corrections is a permanent history'); END;
  CREATE TRIGGER IF NOT EXISTS test_reports_no_delete BEFORE DELETE ON test_reports BEGIN SELECT RAISE(ABORT, 'test_reports are locked'); END;
  CREATE TRIGGER IF NOT EXISTS test_reports_no_update BEFORE UPDATE ON test_reports BEGIN SELECT RAISE(ABORT, 'test_reports are locked'); END;
  CREATE TRIGGER IF NOT EXISTS test_report_corrections_no_delete BEFORE DELETE ON test_report_corrections BEGIN SELECT RAISE(ABORT, 'test_report_corrections is a permanent history'); END;
  CREATE TRIGGER IF NOT EXISTS test_report_corrections_no_update BEFORE UPDATE ON test_report_corrections BEGIN SELECT RAISE(ABORT, 'test_report_corrections is a permanent history'); END;
  `);
});

type Row = Record<string, any>;
export const BUCKETS = ['notStarted', 'passed', 'failed', 'blocked', 'inProgress', 'retest', 'deferred'] as const; // template columns C..I
export type Bucket = typeof BUCKETS[number];
export type Counts = Record<Bucket, number>;
export const BUCKET_LABEL: Record<Bucket, string> = {
  notStarted: 'Not Started', passed: 'Passed', failed: 'Failed', blocked: 'Blocked', inProgress: 'In Progress', retest: 'Retest', deferred: 'Deferred',
};
export const executedOf = (k: Counts) => k.passed + k.failed + k.retest;

export interface Bottleneck { bottleneck: string; impact: string; recommendation: string }
export interface SnapCase { id: string; name: string; module: string; bucket: Bucket; carriedOver?: boolean } // carriedOver: also in an earlier sprint
export interface SnapDefect {
  defectId: string; description: string; reportedAt: string; status: string; assignee: string; resolvedAt: string; open: boolean;
  change: '' | 'New' | 'Changed' | 'Closed'; was?: string; // against the previous report
}
export interface Snapshot {
  reportDate: string; periodFrom: string; periodTo: string;
  scope: { groupIds: number[]; names: string[] };
  previous: { id: number; reportDate: string } | null;
  cases: SnapCase[];
  modules: { module: string; counts: Counts }[]; total: Counts;
  executedInPeriod: { id: string; status: string }[];
  firstRun: string; lastRun: string; reporter: string;
  defects: SnapDefect[];                                     // the rows shown: open ones + the ones closed in this period
  allDefects: { defectId: string; status: string; open: boolean }[]; // every linked ticket, for the next report's comparison
  defectTotals: { total: number; open: number };
  info: { projectName: string; testLead: string; phase: string; status: string; plannedStart: string; plannedEnd: string; actualStart: string; actualEnd: string };
  summary: string; bottlenecks: Bottleneck[];
  name: string;
  importedFrom?: string; // set when the report was imported from a file instead of generated here
}

// ---- case status changes between two moments ----

export type ChangeKind = 'regression' | 'fixed' | 'blocked' | 'unblocked' | 'retest' | 'executed' | 'other' | 'added' | 'removed';
export interface Change { id: string; name: string; module: string; from: Bucket | null; to: Bucket | null; kind: ChangeKind }
export const CHANGE_LABEL: Record<ChangeKind, string> = {
  regression: 'Regressions (passed before, failing now)', fixed: 'Fixed (failed before, passed now)', blocked: 'Newly blocked',
  unblocked: 'Unblocked', retest: 'Fix delivered, waiting for a retest', executed: 'Executed for the first time',
  other: 'Other status changes', added: 'New test cases', removed: 'No longer in the report (trashed or out of scope)',
};
const NOT_RUN: Bucket[] = ['notStarted', 'deferred', 'inProgress'];

function kindOf(from: Bucket, to: Bucket): ChangeKind {
  if (from === 'passed' && (to === 'failed' || to === 'retest')) return 'regression';
  if ((from === 'failed' || from === 'retest') && to === 'passed') return 'fixed';
  if (to === 'blocked') return 'blocked';
  if (from === 'blocked') return 'unblocked';
  if (from === 'failed' && to === 'retest') return 'retest';
  if (NOT_RUN.includes(from) && !NOT_RUN.includes(to)) return 'executed';
  return 'other';
}

/** What changed from `before` to `after`, most important kinds first. */
export function diffCases(before: SnapCase[], after: SnapCase[]): Change[] {
  const old = new Map(before.map((c) => [c.id, c]));
  const now = new Map(after.map((c) => [c.id, c]));
  const out: Change[] = [];
  for (const c of after) {
    const o = old.get(c.id);
    if (!o) out.push({ id: c.id, name: c.name, module: c.module, from: null, to: c.bucket, kind: 'added' });
    else if (o.bucket !== c.bucket) out.push({ id: c.id, name: c.name, module: c.module, from: o.bucket, to: c.bucket, kind: kindOf(o.bucket, c.bucket) });
  }
  for (const o of before) if (!now.has(o.id)) out.push({ id: o.id, name: o.name, module: o.module, from: o.bucket, to: null, kind: 'removed' });
  const order = Object.keys(CHANGE_LABEL);
  return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

// ---- reading / saving ----

/** The date a report is filed under: the newest date correction, else the locked one. */
function dateOf(id: number, locked: string) {
  const c = db.prepare('SELECT report_date FROM test_report_date_corrections WHERE report_id = ? ORDER BY id DESC LIMIT 1').get(id) as Row | undefined;
  return c ? String(c.report_date) : String(locked).slice(0, 10); // strip the '#n' of a reused key (see insertReport)
}
export const dateCorrections = (id: number) =>
  (db.prepare('SELECT id, at, reason, from_date, report_date FROM test_report_date_corrections WHERE report_id = ? ORDER BY id').all(id) as Row[])
    .map((c) => ({ id: c.id as number, at: c.at as string, reason: c.reason as string, from: c.from_date as string, to: c.report_date as string }));

/** The snapshot with the newest correction's texts and date applied. */
function effective(r: Row) {
  const snap = JSON.parse(r.snapshot) as Snapshot;
  snap.reportDate = dateOf(r.id, r.report_date);
  if (snap.previous) {
    const p = db.prepare('SELECT report_date FROM test_reports WHERE id = ?').get(snap.previous.id) as Row | undefined;
    if (p) snap.previous = { ...snap.previous, reportDate: dateOf(snap.previous.id, p.report_date) };
  }
  const corrections = (db.prepare('SELECT id, at, reason, texts FROM test_report_corrections WHERE report_id = ? ORDER BY id').all(r.id) as Row[])
    .map((c) => ({ id: c.id as number, at: c.at as string, reason: c.reason as string, texts: JSON.parse(c.texts) as { summary: string; bottlenecks: Bottleneck[] } }));
  const last = corrections[corrections.length - 1];
  if (last) { snap.summary = last.texts.summary; snap.bottlenecks = last.texts.bottlenecks; }
  // Tickets added after the lock (a correction): shown with the report's own defects, counted in its totals.
  const added = (db.prepare('SELECT defects FROM test_report_defect_additions WHERE report_id = ? ORDER BY id').all(r.id) as Row[]).flatMap((a) => JSON.parse(a.defects) as SnapDefect[]);
  for (const d of added) {
    if (snap.allDefects.some((x) => x.defectId === d.defectId)) continue;
    snap.defects.push(d);
    snap.allDefects.push({ defectId: d.defectId, status: d.status, open: d.open });
    snap.defectTotals = { total: snap.defectTotals.total + 1, open: snap.defectTotals.open + (d.open ? 1 : 0) };
  }
  return { id: r.id as number, snap, corrections };
}
export const defectAdditions = (id: number) =>
  (db.prepare('SELECT id, at, reason, defects FROM test_report_defect_additions WHERE report_id = ? ORDER BY id').all(id) as Row[])
    .map((a) => ({ id: a.id as number, at: a.at as string, reason: a.reason as string, keys: (JSON.parse(a.defects) as SnapDefect[]).map((d) => d.defectId) }));
export function insertDefectAddition(reportId: number, reason: string, defects: SnapDefect[]) {
  db.prepare('INSERT INTO test_report_defect_additions (report_id, at, reason, defects) VALUES (?,?,?,?)')
    .run(reportId, new Date().toISOString(), reason, JSON.stringify(defects));
}

/** The newest locked report; with `groupIds` (a sprint report) the newest one of the same groups, so each sprint has its own chain. */
export function lastReport(groupIds: number[] = []) {
  const key = [...groupIds].sort((a, b) => a - b).join(',');
  const rows = db.prepare('SELECT * FROM test_reports ORDER BY period_to DESC, id DESC').all() as Row[];
  for (const r of rows) {
    const e = effective(r);
    if ([...e.snap.scope.groupIds].sort((a, b) => a - b).join(',') === key) return e;
  }
  return null;
}
const allReports = () => (db.prepare('SELECT * FROM test_reports').all() as Row[]).map(effective);
export function reportOn(day: string) {
  return allReports().find((r) => r.snap.reportDate === day) ?? null;
}
export function getReport(id: number) {
  const r = db.prepare('SELECT * FROM test_reports WHERE id = ?').get(id) as Row | undefined;
  return r ? effective(r) : null;
}
/** Oldest first; `from` / `to` limit the report dates (YYYY-MM-DD, inclusive). */
export function reportsBetween(from = '', to = '') {
  return allReports().filter((r) => r.snap.reportDate >= from && (!to || r.snap.reportDate <= to)).sort((a, b) => a.snap.reportDate.localeCompare(b.snap.reportDate) || a.id - b.id);
}
export function insertDateCorrection(reportId: number, reason: string, from: string, to: string) {
  db.prepare('INSERT INTO test_report_date_corrections (report_id, at, reason, from_date, report_date) VALUES (?,?,?,?,?)')
    .run(reportId, new Date().toISOString(), reason, from, to);
}

export function insertReport(snap: Snapshot) {
  // report_date is UNIQUE, but a report moved to another date (date correction) keeps its locked value there. The
  // callers already checked the effective dates, so a taken key belongs to a moved report: store '<date>#2', '#3'...
  const taken = db.prepare('SELECT 1 FROM test_reports WHERE report_date = ?');
  let key = snap.reportDate;
  for (let n = 2; taken.get(key); n++) key = `${snap.reportDate}#${n}`;
  const r = db.prepare('INSERT INTO test_reports (report_date, period_from, period_to, snapshot) VALUES (?,?,?,?)')
    .run(key, snap.periodFrom, snap.periodTo, JSON.stringify(snap));
  return Number(r.lastInsertRowid);
}
export function insertCorrection(reportId: number, reason: string, texts: { summary: string; bottlenecks: Bottleneck[] }) {
  db.prepare('INSERT INTO test_report_corrections (report_id, at, reason, texts) VALUES (?,?,?,?)')
    .run(reportId, new Date().toISOString(), reason, JSON.stringify(texts));
}

/** The History list: newest first. */
export function listReports() {
  return allReports().sort((a, b) => b.snap.reportDate.localeCompare(a.snap.reportDate) || b.id - a.id).map((r) => {
    const { id, snap, corrections } = r;
    return {
      id, reportDate: snap.reportDate, periodFrom: snap.periodFrom, periodTo: snap.periodTo, scope: snap.scope.names,
      cases: snap.cases.length, executed: executedOf(snap.total), totals: snap.total, executedInPeriod: snap.executedInPeriod.length,
      openDefects: snap.defectTotals.open, status: snap.info.status, corrections: corrections.length, importedFrom: snap.importedFrom ?? '',
      changes: snap.previous ? diffCases(reportCases(snap.previous.id), snap.cases).length : null,
    };
  });
}
function reportCases(id: number) {
  const r = db.prepare('SELECT snapshot FROM test_reports WHERE id = ?').get(id) as Row | undefined;
  return r ? (JSON.parse(r.snapshot) as Snapshot).cases : [];
}

/** Two locked reports side by side (older one first): case status changes, defect changes, the totals of both. */
export function compareReports(a: number, b: number) {
  const x = getReport(a), y = getReport(b);
  if (!x || !y) return null;
  const [older, newer] = x.snap.periodTo <= y.snap.periodTo ? [x, y] : [y, x];
  const before = new Map(older.snap.allDefects.map((d) => [d.defectId, d]));
  const defects = newer.snap.allDefects.flatMap((d) => {
    const o = before.get(d.defectId);
    if (!o) return [{ defectId: d.defectId, from: null as string | null, to: d.status, open: d.open }];
    return o.status !== d.status ? [{ defectId: d.defectId, from: o.status, to: d.status, open: d.open }] : [];
  });
  const side = (r: typeof x) => ({ id: r.id, reportDate: r.snap.reportDate, periodTo: r.snap.periodTo, cases: r.snap.cases.length, executed: executedOf(r.snap.total), totals: r.snap.total, openDefects: r.snap.defectTotals.open, scope: r.snap.scope.names });
  return { older: side(older), newer: side(newer), changes: diffCases(older.snap.cases, newer.snap.cases), defects };
}
