import { db, NOT_TRASHED, LATEST_RUN, onOpen } from './db';
import { automatedIds } from './automation';
import { applyVerdict, event, Ledger, recordOverride } from './history';
import './groups'; // the suite is the "Regression" group: make sure case_groups exists

// Regression track. The same test cases, run as "Regression #1, #2, ..." (runs.track = 'regression', runs.reg_no). Their
// results never change a case's SIT status, the Bugs / Blocked tabs, the SIT history or the Test Report: they have their own
// latest status, their own issues (regression_issues / regression_events, append-only like the SIT history), corrections,
// notes and Jira links. A regression finding reaches SIT only when the tester promotes it (a SIT correction, logged).
// The suite = the automated cases in the "Regression" group (created on first use); a run can also take every automated case.
onOpen(() => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS regression_issues (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    test_case_id TEXT NOT NULL,
    kind TEXT NOT NULL,              -- Bug | Blocked
    status TEXT NOT NULL,            -- Open | Resolved | Reclassified
    first_run_id INTEGER, first_seen_at TEXT NOT NULL,
    last_run_id INTEGER,  last_seen_at TEXT NOT NULL,
    occurrences INTEGER NOT NULL DEFAULT 1,
    reopen_count INTEGER NOT NULL DEFAULT 0,
    resolved_run_id INTEGER, resolved_at TEXT, resolution TEXT,
    summary TEXT NOT NULL DEFAULT '',
    filed_at TEXT,
    UNIQUE (test_case_id, kind)
  );
  CREATE TABLE IF NOT EXISTS regression_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    test_case_id TEXT NOT NULL,
    kind TEXT,
    type TEXT NOT NULL,               -- opened | reopened | resolved | reclassified | override | override_reset | note | jira_linked | jira_unlinked | promoted
    run_id INTEGER,
    at TEXT NOT NULL,
    from_status TEXT, to_status TEXT,
    detail TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_regression_events_case ON regression_events (test_case_id, id);
  CREATE TABLE IF NOT EXISTS regression_override (
    test_case_id TEXT PRIMARY KEY, run_id INTEGER NOT NULL, status TEXT NOT NULL, comment TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS regression_jira (test_case_id TEXT PRIMARY KEY, issue_key TEXT NOT NULL, linked_at TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS regression_events_no_delete BEFORE DELETE ON regression_events BEGIN SELECT RAISE(ABORT, 'regression_events is a permanent history'); END;
  CREATE TRIGGER IF NOT EXISTS regression_events_no_update BEFORE UPDATE ON regression_events BEGIN SELECT RAISE(ABORT, 'regression_events is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS regression_issues_no_delete BEFORE DELETE ON regression_issues BEGIN SELECT RAISE(ABORT, 'regression_issues is a permanent history'); END;
  `);
});

type Row = Record<string, any>;
export class RegressionError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

const now = () => new Date().toISOString();
const regNoOf = (runId: number) => (db.prepare('SELECT reg_no FROM runs WHERE id = ?').get(runId) as Row | undefined)?.reg_no as number | undefined;
export const REG_LEDGER: Ledger = { issues: 'regression_issues', events: 'regression_events', runName: (id) => `Regression #${regNoOf(id) ?? '?'}` };
const byIdNumber = (col: string) => `CAST(SUBSTR(${col}, 4) AS INTEGER)`;
const VERDICTS = ['Passed', 'Failed', 'Blocked'];

/** Called by the runner when a case of a regression run finishes. */
export function recordRegressionResult(caseId: string, runId: number, status: string, error: string | null) {
  if (!VERDICTS.includes(status)) return; // Not Run says nothing about the case
  applyVerdict(caseId, runId, status, error ?? '', now(), 'run', REG_LEDGER);
}

// ---- the suite ----

export const SUITE_GROUP = 'Regression';
function suiteGroup(): { id: number; name: string } {
  const g = db.prepare('SELECT id, name FROM case_groups WHERE name = ? COLLATE NOCASE').get(SUITE_GROUP) as { id: number; name: string } | undefined;
  if (g) return g;
  const r = db.prepare('INSERT INTO case_groups (name, created_at) VALUES (?, ?)').run(SUITE_GROUP, now());
  return { id: Number(r.lastInsertRowid), name: SUITE_GROUP };
}
const memberIds = (groupId: number) =>
  (db.prepare(`SELECT test_case_id AS id FROM case_group_members WHERE group_id = ? AND ${NOT_TRASHED('test_case_id')}`).all(groupId) as Row[]).map((r) => r.id as string);
const lockedIds = () => new Set((db.prepare('SELECT test_case_id AS id FROM locked_cases').all() as Row[]).map((r) => r.id as string));

/** The cases a regression run takes. scope: 'suite' (the Regression group) | 'all' (every automated case) | ids. */
export function regressionPick(body: any): { ids: string[]; scope: string } {
  const auto = automatedIds();
  const locked = lockedIds();
  const runnable = (ids: string[]) => ids.filter((id) => auto.has(id) && !locked.has(id));
  if (Array.isArray(body?.ids) && body.ids.length) {
    const ids = runnable(body.ids.map(String));
    return { ids, scope: ids.length === 1 ? ids[0] : `${ids.length} selected` };
  }
  if (body?.scope === 'all') {
    const all = (db.prepare(`SELECT id FROM test_cases WHERE ${NOT_TRASHED('id')}`).all() as Row[]).map((r) => r.id as string);
    return { ids: runnable(all), scope: 'All automated' };
  }
  const g = suiteGroup();
  const ids = runnable(memberIds(g.id));
  if (!ids.length) throw new RegressionError(`The "${g.name}" group has no automated, unlocked cases yet. Add cases to it (Test cases → 🏷 Groups) or run all automated.`, 409);
  return { ids, scope: `Suite: ${g.name}` };
}

// ---- the Regression tab ----

const RUN_COUNTS = `
  (SELECT COUNT(*) FROM results WHERE run_id=u.id) AS total,
  (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status='Passed') AS passed,
  (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status='Failed') AS failed,
  (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status IN ('Blocked','Skipped')) AS blocked,
  (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status='Not Run') AS not_run`;

export function regressionOverview() {
  const g = suiteGroup();
  const auto = automatedIds();
  const locked = lockedIds();
  const members = new Set(memberIds(g.id));
  const runs = db.prepare(`
    SELECT u.id, u.reg_no, u.started_at, u.finished_at, u.status, u.scope, u.headed, u.error, ${RUN_COUNTS},
      (SELECT status FROM auto_reviews WHERE run_id=u.id) AS review_status
    FROM runs u WHERE u.track = 'regression' ORDER BY u.reg_no DESC LIMIT 200`).all() as Row[];
  const open = new Map<string, string[]>();
  for (const i of db.prepare(`SELECT test_case_id, kind FROM regression_issues WHERE status = 'Open'`).all() as Row[]) {
    open.set(i.test_case_id, [...(open.get(i.test_case_id) ?? []), i.kind]);
  }
  const cases = (db.prepare(`
    SELECT t.id, t.module, t.feature, t.name, t.priority,
      r.run_id, ru.reg_no, ru.started_at AS run_at, r.status AS auto_status, r.duration_ms,
      CASE WHEN o.run_id = r.run_id THEN o.status ELSE r.status END AS status,
      CASE WHEN o.run_id = r.run_id THEN o.comment ELSE r.error END AS detail,
      COALESCE(o.run_id = r.run_id, 0) AS overridden, r.screenshot, j.issue_key AS jira_key
    FROM test_cases t
    LEFT JOIN results r ON r.test_case_id = t.id AND r.run_id = ${LATEST_RUN('t.id', 'regression')}
    LEFT JOIN runs ru ON ru.id = r.run_id
    LEFT JOIN regression_override o ON o.test_case_id = t.id
    LEFT JOIN regression_jira j ON j.test_case_id = t.id
    WHERE ${NOT_TRASHED('t.id')}
    ORDER BY ${byIdNumber('t.id')}`).all() as Row[])
    .filter((c) => members.has(c.id) || c.run_id != null)
    .map((c) => ({ ...c, overridden: !!c.overridden, in_suite: members.has(c.id), automated: auto.has(c.id), locked: locked.has(c.id), open_issues: open.get(c.id) ?? [] }));
  const issues = db.prepare(`
    SELECT i.*, t.module, t.name, f.reg_no AS first_reg_no, l.reg_no AS last_reg_no, s.reg_no AS resolved_reg_no, j.issue_key AS jira_key
    FROM regression_issues i LEFT JOIN test_cases t ON t.id = i.test_case_id
    LEFT JOIN runs f ON f.id = i.first_run_id LEFT JOIN runs l ON l.id = i.last_run_id LEFT JOIN runs s ON s.id = i.resolved_run_id
    LEFT JOIN regression_jira j ON j.test_case_id = i.test_case_id
    WHERE ${NOT_TRASHED('i.test_case_id')}
    ORDER BY CASE i.status WHEN 'Open' THEN 0 ELSE 1 END, ${byIdNumber('i.test_case_id')}, i.kind`).all();
  const runnable = [...members].filter((id) => auto.has(id) && !locked.has(id)).length;
  return { group: { id: g.id, name: g.name }, suite: { members: members.size, runnable }, runs, cases, issues };
}

// ---- execution report of one regression run ----

type Change = 'regression' | 'fixed' | 'blocked' | 'unblocked' | 'new' | 'still-failing';
function changeOf(prev: string | undefined, cur: string): Change | null {
  if (!VERDICTS.includes(cur)) return null;
  if (!prev || !VERDICTS.includes(prev)) return 'new';
  if (prev === 'Passed' && cur === 'Failed') return 'regression';
  if (prev !== 'Passed' && cur === 'Passed') return prev === 'Blocked' ? 'unblocked' : 'fixed';
  if (cur === 'Blocked' && prev !== 'Blocked') return 'blocked';
  if (prev === 'Blocked' && cur !== 'Blocked') return 'unblocked';
  if (prev === 'Failed' && cur === 'Failed') return 'still-failing';
  return null;
}
const runResults = (runId: number) => db.prepare(`
  SELECT r.test_case_id AS id, t.name, t.module, t.feature, t.priority, r.status AS auto_status, r.duration_ms, r.screenshot,
    COALESCE(o.status, r.status) AS status, COALESCE(o.comment, r.error) AS detail, (o.test_case_id IS NOT NULL) AS overridden
  FROM results r LEFT JOIN test_cases t ON t.id = r.test_case_id
  LEFT JOIN regression_override o ON o.test_case_id = r.test_case_id AND o.run_id = r.run_id
  WHERE r.run_id = ? ORDER BY ${byIdNumber('r.test_case_id')}`).all(runId) as Row[];

export function regressionReport(runId: number) {
  const run = db.prepare(`SELECT id, reg_no, started_at, finished_at, status, scope, headed, error FROM runs WHERE id = ? AND track = 'regression'`).get(runId) as Row | undefined;
  if (!run) throw new RegressionError('Regression run not found', 404);
  const results: Row[] = runResults(runId).map((r) => ({ ...r, overridden: !!r.overridden }));
  const count = (list: Row[], ...s: string[]) => list.filter((r) => s.includes(r.status)).length;
  const totals = {
    total: results.length, passed: count(results, 'Passed'), failed: count(results, 'Failed'), blocked: count(results, 'Blocked', 'Skipped'),
    notRun: count(results, 'Not Run'), pending: count(results, 'Queued', 'Running'),
  };
  const executed = totals.passed + totals.failed + totals.blocked;
  const modules = new Map<string, { module: string; total: number; passed: number; failed: number; blocked: number; notRun: number }>();
  for (const r of results) {
    const m = String(r.module ?? '—');
    const e = modules.get(m) ?? { module: m, total: 0, passed: 0, failed: 0, blocked: 0, notRun: 0 };
    e.total++;
    if (r.status === 'Passed') e.passed++; else if (r.status === 'Failed') e.failed++; else if (r.status === 'Blocked') e.blocked++; else e.notRun++;
    modules.set(m, e);
  }
  const prevRun = db.prepare(`SELECT id, reg_no, started_at FROM runs WHERE track = 'regression' AND reg_no < ? AND status NOT IN ('running','cancelled')
    ORDER BY reg_no DESC LIMIT 1`).get(run.reg_no) as Row | undefined;
  const prev = new Map(prevRun ? runResults(prevRun.id).map((r) => [r.id as string, r.status as string]) : []);
  const changes = results.flatMap((r) => {
    const kind = prevRun ? changeOf(prev.get(r.id), r.status) : null;
    return kind ? [{ id: r.id, name: r.name, module: r.module, from: prev.get(r.id) ?? null, to: r.status, kind }] : [];
  });
  const issueEvents = db.prepare(`SELECT test_case_id AS id, kind, type, detail FROM regression_events WHERE run_id = ? AND type IN ('opened','reopened','resolved')
    ORDER BY ${byIdNumber('test_case_id')}`).all(runId);
  const durationMs = run.finished_at ? new Date(run.finished_at).getTime() - new Date(run.started_at).getTime() : null;
  return {
    run: { ...run, durationMs }, totals, executed, passRate: executed ? Math.round((totals.passed / executed) * 1000) / 10 : null,
    modules: [...modules.values()].sort((a, b) => a.module.localeCompare(b.module)),
    previous: prevRun ? { id: prevRun.id, regNo: prevRun.reg_no, startedAt: prevRun.started_at } : null,
    changes, issueEvents, results,
  };
}

// ---- triage of one case (regression side only) ----

const latestRegRun = (caseId: string) => (db.prepare(`SELECT ${LATEST_RUN('?', 'regression')} AS run_id`).get(caseId) as Row).run_id as number | null;
const autoStatus = (runId: number, caseId: string) =>
  (db.prepare('SELECT status, error FROM results WHERE run_id = ? AND test_case_id = ?').get(runId, caseId) as Row | undefined) ?? { status: 'Not Run', error: '' };

/** Correct the verdict of the case's latest regression result (status: Passed | Failed | Blocked). */
export function setRegressionResult(caseId: string, status: string, comment: string) {
  if (!VERDICTS.includes(status)) throw new RegressionError('Status must be Passed, Failed or Blocked');
  const runId = latestRegRun(caseId);
  if (!runId) throw new RegressionError('This case has not been run in regression yet', 409);
  const text = String(comment ?? '').trim();
  db.prepare(`INSERT INTO regression_override (test_case_id, run_id, status, comment, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(test_case_id) DO UPDATE SET run_id=excluded.run_id, status=excluded.status, comment=excluded.comment, updated_at=excluded.updated_at`)
    .run(caseId, runId, status, text, now());
  const auto = autoStatus(runId, caseId);
  event(caseId, null, 'override', runId, now(), auto.status, status, text, REG_LEDGER);
  applyVerdict(caseId, runId, status, text || (status === 'Blocked' ? 'Reclassified by tester' : ''), now(), 'override', REG_LEDGER);
  return { ok: true };
}

/** Back to what the automation reported in regression. */
export function resetRegressionResult(caseId: string) {
  const o = db.prepare('SELECT run_id FROM regression_override WHERE test_case_id = ?').get(caseId) as Row | undefined;
  db.prepare('DELETE FROM regression_override WHERE test_case_id = ?').run(caseId);
  if (o) {
    const auto = autoStatus(o.run_id, caseId);
    event(caseId, null, 'override_reset', o.run_id, now(), null, auto.status, 'Back to the automation result', REG_LEDGER);
    applyVerdict(caseId, o.run_id, auto.status, auto.error ?? '', now(), 'override', REG_LEDGER);
  }
  return { ok: true };
}

export function addRegressionNote(caseId: string, text: string) {
  const t = String(text ?? '').trim();
  if (!t) throw new RegressionError('Note is empty');
  event(caseId, null, 'note', latestRegRun(caseId), now(), null, null, t, REG_LEDGER);
  return { ok: true };
}

/** key: a Jira issue key or link; empty removes the link. */
export function setRegressionJira(caseId: string, raw: string) {
  const s = String(raw ?? '').trim();
  const key = (/(?:\/browse\/|selectedIssue=)([A-Z][A-Z0-9_]*-\d+)/i.exec(s)?.[1] ?? s).toUpperCase();
  if (key && !/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) throw new RegressionError('Enter a Jira issue key like PROJ-123, or paste the issue link');
  const previous = (db.prepare('SELECT issue_key FROM regression_jira WHERE test_case_id = ?').get(caseId) as Row | undefined)?.issue_key ?? null;
  if (key === (previous ?? '')) return { ok: true, key: previous };
  const at = now();
  if (key) {
    db.prepare('INSERT OR REPLACE INTO regression_jira (test_case_id, issue_key, linked_at) VALUES (?, ?, ?)').run(caseId, key, at);
    db.prepare(`UPDATE regression_issues SET filed_at = COALESCE(filed_at, ?) WHERE test_case_id = ? AND kind = 'Bug'`).run(at, caseId);
  } else db.prepare('DELETE FROM regression_jira WHERE test_case_id = ?').run(caseId);
  event(caseId, 'Bug', key ? 'jira_linked' : 'jira_unlinked', null, at, previous, key || null, '', REG_LEDGER);
  return { ok: true, key: key || null };
}

/**
 * Copy the case's regression finding (Failed / Blocked) to SIT as a tester correction of its latest SIT result, so it shows
 * on the Bugs / Blocked tabs and in the Test Report. Logged in both histories; the next SIT run of the case replaces it.
 */
export function promoteToSit(caseId: string, comment: string) {
  const regRun = latestRegRun(caseId);
  if (!regRun) throw new RegressionError('This case has not been run in regression yet', 409);
  const o = db.prepare('SELECT status, comment FROM regression_override WHERE test_case_id = ? AND run_id = ?').get(caseId, regRun) as Row | undefined;
  const auto = autoStatus(regRun, caseId);
  const status = o?.status ?? auto.status;
  if (status !== 'Failed' && status !== 'Blocked') throw new RegressionError('Only a Failed or Blocked regression result can be promoted to SIT', 409);
  const why = String(comment ?? '').trim() || String(o?.comment || auto.error || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  const text = `From Regression #${regNoOf(regRun)}${why ? `: ${why}` : ''}`.slice(0, 2000);
  const sitRun = (db.prepare(`SELECT ${LATEST_RUN('?')} AS run_id`).get(caseId) as Row).run_id ?? 0;
  const at = now();
  db.prepare(`INSERT INTO status_override (test_case_id, run_id, status, comment, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(test_case_id) DO UPDATE SET run_id=excluded.run_id, status=excluded.status, comment=excluded.comment, updated_at=excluded.updated_at`)
    .run(caseId, sitRun, status, text, at);
  const sitAuto = sitRun ? autoStatus(sitRun, caseId).status : 'Not Run';
  recordOverride(caseId, sitRun, sitAuto, status, text);
  db.prepare('INSERT OR REPLACE INTO case_reviewed (test_case_id, run_id, reviewed_at) VALUES (?, 0, ?)').run(caseId, at);
  event(caseId, status === 'Failed' ? 'Bug' : 'Blocked', 'promoted', regRun, at, null, status, text, REG_LEDGER);
  return { ok: true, status };
}

/** The regression story of one case, newest first: every regression result merged with the regression ledger. */
export function regressionTimeline(caseId: string) {
  const runs = db.prepare(`
    SELECT r.run_id, u.reg_no, r.status, r.error, r.screenshot, COALESCE(u.finished_at, u.started_at) AS at
    FROM results r JOIN runs u ON u.id = r.run_id
    WHERE r.test_case_id = ? AND u.track = 'regression' AND r.status IN ('Passed','Failed','Blocked','Skipped','Not Run')`).all(caseId) as Row[];
  const events = db.prepare('SELECT e.*, u.reg_no FROM regression_events e LEFT JOIN runs u ON u.id = e.run_id WHERE e.test_case_id = ?').all(caseId) as Row[];
  const items = [
    ...runs.map((r) => ({ type: 'run', at: r.at as string, runId: r.run_id as number, regNo: r.reg_no as number | null, kind: null as string | null, status: (r.status === 'Skipped' ? 'Blocked' : r.status) as string | null, detail: (r.error ?? '') as string, screenshot: r.screenshot as string | null, from: null as string | null, seq: 0 })),
    ...events.map((e) => ({ type: e.type as string, at: e.at as string, runId: e.run_id as number | null, regNo: e.reg_no as number | null, kind: e.kind as string | null, status: e.to_status as string | null, detail: e.detail as string, screenshot: null as string | null, from: e.from_status as string | null, seq: e.id as number })),
  ];
  return items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.seq - a.seq));
}
