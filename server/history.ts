import fs from 'node:fs';
import path from 'node:path';
import { db, dataDir, SIT_RUNS } from './db';

type Row = Record<string, any>;
export type Kind = 'Bug' | 'Blocked';
type Source = 'run' | 'override';

/** Where a history is kept: the SIT one (case_issues / case_events) or the regression one (server/regression.ts). */
export interface Ledger { issues: string; events: string; runName: (runId: number) => string }
export const SIT_LEDGER: Ledger = { issues: 'case_issues', events: 'case_events', runName: (id) => `run #${id}` };

const now = () => new Date().toISOString();
const line = (s: string | null | undefined) =>
  String(s ?? '').split('\n').map((l) => l.trim()).find(Boolean)?.replace(/^Error:\s*/, '').slice(0, 300) ?? '';

export function event(caseId: string, kind: Kind | null, type: string, runId: number | null, at: string, from: string | null, to: string | null, detail = '', L = SIT_LEDGER) {
  db.prepare(`INSERT INTO ${L.events} (test_case_id, kind, type, run_id, at, from_status, to_status, detail) VALUES (?,?,?,?,?,?,?,?)`)
    .run(caseId, kind, type, runId, at, from, to, detail);
}

const getIssue = (caseId: string, kind: Kind, L: Ledger) =>
  db.prepare(`SELECT * FROM ${L.issues} WHERE test_case_id = ? AND kind = ?`).get(caseId, kind) as Row | undefined;

/** Open a new issue, or bring a Resolved/Reclassified one back; an Open one just records another sighting. */
function raise(caseId: string, kind: Kind, runId: number, at: string, summary: string, source: Source, L: Ledger) {
  const cur = getIssue(caseId, kind, L);
  if (!cur) {
    db.prepare(`INSERT INTO ${L.issues} (test_case_id, kind, status, first_run_id, first_seen_at, last_run_id, last_seen_at, summary)
      VALUES (?,?, 'Open', ?,?,?,?,?)`).run(caseId, kind, runId, at, runId, at, summary);
    event(caseId, kind, 'opened', runId, at, null, 'Open', summary, L);
  } else if (cur.status !== 'Open') {
    db.prepare(`UPDATE ${L.issues} SET status='Open', last_run_id=?, last_seen_at=?, occurrences=occurrences+?, reopen_count=reopen_count+?,
      resolved_run_id=NULL, resolved_at=NULL, resolution=NULL, summary=? WHERE id=?`)
      .run(runId, at, source === 'run' ? 1 : 0, source === 'run' ? 1 : 0, summary, cur.id); // undoing a manual correction is not a regression
    event(caseId, kind, 'reopened', runId, at, cur.status, 'Open', summary, L);
  } else {
    const newRun = source === 'run' && cur.last_run_id !== runId;
    db.prepare(`UPDATE ${L.issues} SET last_run_id=?, last_seen_at=?, occurrences=occurrences+?, summary=? WHERE id=?`)
      .run(Math.max(runId, cur.last_run_id ?? 0), at, newRun ? 1 : 0, summary || cur.summary, cur.id);
  }
}

function close(caseId: string, kind: Kind, to: 'Resolved' | 'Reclassified', runId: number, at: string, resolution: string, L: Ledger) {
  const cur = getIssue(caseId, kind, L);
  if (!cur || cur.status !== 'Open') return;
  db.prepare(`UPDATE ${L.issues} SET status=?, resolved_run_id=?, resolved_at=?, resolution=? WHERE id=?`).run(to, runId, at, resolution, cur.id);
  event(caseId, kind, to === 'Resolved' ? 'resolved' : 'reclassified', runId, at, 'Open', to, resolution, L);
}

/**
 * Feed one effective verdict (Passed | Failed | Blocked) of a test case into the history.
 *  Failed  -> Bug opened/reopened; a Blocked issue is lifted (the case runs again).
 *  Blocked -> Blocked opened/reopened; an open Bug is only reclassified when the tester says so (override).
 *  Passed  -> Bug resolved (fixed) and Blocked lifted.
 */
export function applyVerdict(caseId: string, runId: number, status: string, detail: string, at = now(), source: Source = 'run', L = SIT_LEDGER) {
  const summary = line(detail);
  if (status === 'Failed') {
    raise(caseId, 'Bug', runId, at, summary, source, L);
    close(caseId, 'Blocked', 'Resolved', runId, at, 'Case executes again (result: Failed)', L);
  } else if (status === 'Blocked') {
    raise(caseId, 'Blocked', runId, at, summary || 'No reason recorded', source, L);
    if (source === 'override') close(caseId, 'Bug', 'Reclassified', runId, at, 'Tester reclassified the failure as Blocked, not a bug', L);
  } else if (status === 'Passed') {
    close(caseId, 'Bug', 'Resolved', runId, at, `Passed in ${L.runName(runId)}`, L);
    close(caseId, 'Blocked', 'Resolved', runId, at, `Passed in ${L.runName(runId)}`, L);
  } else if (status === 'Not Run' && source === 'override') {
    // Tester reset the case to Not executed: its last verdict no longer applies.
    close(caseId, 'Bug', 'Reclassified', runId, at, `Reset to Not executed: ${summary}`, L);
    close(caseId, 'Blocked', 'Reclassified', runId, at, `Reset to Not executed: ${summary}`, L);
  }
}

/** Called by the runner when a case finishes. Any manual correction made for an earlier run no longer applies. */
export function recordResult(caseId: string, runId: number, status: string, error: string | null) {
  if (!['Passed', 'Failed', 'Blocked'].includes(status)) return; // Not Run says nothing about the case
  applyVerdict(caseId, runId, status, error ?? '', now(), 'run');
}

/** Tester corrected (status) or reset (null) the verdict of the latest run. Always logged, so earlier comments are never lost. */
export function recordOverride(caseId: string, runId: number, autoStatus: string, status: string | null, comment: string) {
  const at = now();
  if (status === null) {
    event(caseId, null, 'override_reset', runId, at, null, autoStatus, 'Back to the automation result');
    const auto = db.prepare('SELECT error FROM results WHERE run_id=? AND test_case_id=?').get(runId, caseId) as Row | undefined;
    applyVerdict(caseId, runId, autoStatus, auto?.error ?? '', at, 'override');
    return;
  }
  event(caseId, null, 'override', runId, at, autoStatus, status, comment);
  applyVerdict(caseId, runId, status, comment || (status === 'Blocked' ? 'Reclassified by tester' : ''), at, 'override');
}

export function recordNote(caseId: string, text: string) {
  const last = db.prepare(`SELECT MAX(run_id) AS r FROM results WHERE test_case_id=? AND run_id IN ${SIT_RUNS}`).get(caseId) as Row;
  event(caseId, null, 'note', last.r ?? null, now(), null, null, text);
}

/** The test case itself was created or edited in the dashboard. `fields` (the labels that changed) goes in to_status. */
export function recordCaseChange(caseId: string, type: 'created' | 'edited', fields: string, detail: string, at = now()) {
  event(caseId, null, type, null, at, null, fields || null, detail);
}

export function recordFiled(caseId: string, filed: boolean) {
  const at = now();
  db.prepare(`UPDATE case_issues SET filed_at=? WHERE test_case_id=? AND kind='Bug'`).run(filed ? at : null, caseId);
  event(caseId, 'Bug', filed ? 'ticket_filed' : 'ticket_unfiled', null, at, null, null, '');
}

/** key: the Jira issue now linked to the bug, or null when the link was removed (detail keeps the old key). */
export function recordJiraLink(caseId: string, key: string | null, previous: string | null) {
  event(caseId, 'Bug', key ? 'jira_linked' : 'jira_unlinked', null, now(), previous, key, '');
}

/** Rebuild the history of everything recorded before this feature existed, once. */
export function backfillHistory() {
  if (db.prepare(`SELECT value FROM meta WHERE key='history_backfilled'`).get()) return;
  backupDb('before-backfill');
  db.exec('BEGIN');
  try {
    const rows = db.prepare(`
      SELECT r.test_case_id, r.run_id, r.status, r.error, COALESCE(u.finished_at, u.started_at) AS at
      FROM results r JOIN runs u ON u.id = r.run_id
      WHERE u.track = 'sit' AND r.status IN ('Passed','Failed','Blocked','Skipped') ORDER BY r.run_id, r.test_case_id`).all() as Row[];
    for (const r of rows) applyVerdict(r.test_case_id, r.run_id, r.status === 'Skipped' ? 'Blocked' : r.status, r.error ?? '', r.at, 'run');
    for (const o of db.prepare('SELECT * FROM status_override').all() as Row[]) {
      const auto = db.prepare('SELECT status FROM results WHERE run_id=? AND test_case_id=?').get(o.run_id, o.test_case_id) as Row | undefined;
      event(o.test_case_id, null, 'override', o.run_id, o.updated_at, auto?.status ?? null, o.status, o.comment);
      applyVerdict(o.test_case_id, o.run_id, o.status, o.comment, o.updated_at, 'override');
    }
    for (const f of db.prepare('SELECT * FROM bug_filed').all() as Row[]) {
      db.prepare(`UPDATE case_issues SET filed_at=? WHERE test_case_id=? AND kind='Bug'`).run(f.filed_at, f.test_case_id);
      event(f.test_case_id, 'Bug', 'ticket_filed', null, f.filed_at, null, null, '');
    }
    db.prepare(`INSERT INTO meta (key, value) VALUES ('history_backfilled', ?)`).run(now());
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** The whole story of one test case, newest first: every run result merged with the ledger events. */
export function timeline(caseId: string) {
  const runs = db.prepare(`
    SELECT r.run_id, r.status, r.error, r.screenshot, COALESCE(u.finished_at, u.started_at) AS at
    FROM results r JOIN runs u ON u.id = r.run_id
    WHERE r.test_case_id = ? AND u.track = 'sit' AND r.status IN ('Passed','Failed','Blocked','Skipped','Not Run')`).all(caseId) as Row[];
  const events = db.prepare('SELECT * FROM case_events WHERE test_case_id = ?').all(caseId) as Row[];
  const items = [
    ...runs.map((r) => ({ type: 'run', at: r.at as string, runId: r.run_id as number, kind: null as string | null, status: (r.status === 'Skipped' ? 'Blocked' : r.status) as string | null, detail: (r.error ?? '') as string, screenshot: r.screenshot as string | null, from: null as string | null, seq: 0 })),
    ...events.map((e) => ({ type: e.type as string, at: e.at as string, runId: e.run_id as number | null, kind: e.kind as string | null, status: e.to_status as string | null, detail: e.detail as string, screenshot: null as string | null, from: e.from_status as string | null, seq: e.id as number })),
  ];
  return items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.seq - a.seq));
}

/** The registry: every bug/blocker ever raised, resolved ones included. */
export function issues() {
  return db.prepare(`
    SELECT i.*, t.module, t.feature, t.name
    FROM case_issues i LEFT JOIN test_cases t ON t.id = i.test_case_id
    WHERE i.test_case_id NOT IN (SELECT test_case_id FROM trashed_cases)
    ORDER BY CASE i.status WHEN 'Open' THEN 0 ELSE 1 END, CAST(SUBSTR(i.test_case_id, 4) AS INTEGER), i.kind`).all();
}

/** Keep dated snapshots of the database (the history lives only there). The newest 20 are kept. */
export function backupDb(reason: string) {
  try {
    const dir = path.join(dataDir(), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = now().replace(/[:.]/g, '-').slice(0, 19);
    const file = path.join(dir, `dashboard-${stamp}-${reason}.db`);
    if (fs.existsSync(file)) return;
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.db')).sort();
    files.slice(0, Math.max(0, files.length - 20)).forEach((f) => fs.unlinkSync(path.join(dir, f)));
  } catch (e) {
    console.warn('Backup failed:', (e as Error).message);
  }
}
