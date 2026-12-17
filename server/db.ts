import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import fs from 'node:fs';
import { projectDataDir, projectDir, projectExists, ProjectError } from './projects';

// Every project has its own database (projects/<slug>/data/dashboard.db). The project of the work in progress travels
// with it: withProject() runs a request, a run or a timer tick for one project, and `db` / dataDir() are that project's.
// The tables are created when a project's database is first opened: modules register their schema and start-up steps
// with onOpen() instead of running them at import time.
const scope = new AsyncLocalStorage<string>();
const opened = new Map<string, DatabaseSync>();
const openSteps: (() => void)[] = [];

/** The project of the work in progress. */
export function currentProject(): string {
  const slug = scope.getStore();
  if (!slug) throw new ProjectError(400, 'No project selected');
  return slug;
}
export const hasProject = () => !!scope.getStore();

/** Runs fn for one project: `db`, dataDir() and everything started inside it (child processes, timers) are that project's. */
export function withProject<T>(slug: string, fn: () => T): T {
  if (!projectExists(slug)) throw new ProjectError(404, `Project "${slug}" not found`);
  return scope.run(slug, fn);
}

/** Registers a schema / start-up step that runs once for every project database, when it is opened. */
export function onOpen(step: () => void) { openSteps.push(step); }

function dbOf(slug: string): DatabaseSync {
  let d = opened.get(slug);
  if (d) return d;
  const dir = projectDataDir(slug);
  fs.mkdirSync(dir, { recursive: true });
  d = new DatabaseSync(path.join(dir, 'dashboard.db'));
  opened.set(slug, d);
  scope.run(slug, () => { for (const step of openSteps) step(); });
  return d;
}

/** Closes a project's database (before its folder is deleted: Windows will not remove an open file). */
export function closeProjectDb(slug: string) {
  opened.get(slug)?.close();
  opened.delete(slug);
}

/** This project's folder (projects/<slug>): its tests/, playwright.config.ts and .env. */
export const projectRoot = () => projectDir(currentProject());

/** This project's data folder (database, screenshots, exports, backups). */
export const dataDir = () => projectDataDir(currentProject());

/** The current project's database. */
export const db: DatabaseSync = new Proxy({} as DatabaseSync, {
  get(_t, key) {
    const d = dbOf(currentProject()) as unknown as Record<PropertyKey, unknown>;
    const v = d[key];
    return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v;
  },
});

onOpen(() => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS test_cases (
    id TEXT PRIMARY KEY,
    module TEXT, feature TEXT, name TEXT, description TEXT,
    preconditions TEXT, test_data TEXT, steps TEXT, expected TEXT,
    priority TEXT, requirement_ids TEXT, notes TEXT
  );
  CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL,          -- running | passed | failed | error | cancelled
    scope TEXT,                    -- human readable, e.g. "All automated"
    headed INTEGER DEFAULT 0,
    error TEXT,
    log TEXT DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS results (
    run_id INTEGER NOT NULL,
    test_case_id TEXT NOT NULL,
    status TEXT NOT NULL,          -- Queued | Running | Passed | Failed | Blocked | Not Run
    duration_ms INTEGER,
    error TEXT,
    screenshot TEXT,
    PRIMARY KEY (run_id, test_case_id)
  );
  `);
});

// Manual triage of failed cases: a bug's status ("Open" unless changed) and the comments left on it.
onOpen(() => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS bug_triage (
    test_case_id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bug_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT, test_case_id TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL
  );
  `);
});

// A tester can correct the automation's verdict for a test case (e.g. a "Failed" that is really "Blocked") and leave a
// comment. It applies to the latest run only: the next run of the case produces a fresh result.
onOpen(() => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS status_override (
    test_case_id TEXT PRIMARY KEY, run_id INTEGER NOT NULL, status TEXT NOT NULL, comment TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
  );
  `);
});

// Bugs the tester has already written up as a ticket (a simple "created" mark to keep track).
onOpen(() => {
  db.exec(`CREATE TABLE IF NOT EXISTS bug_filed (test_case_id TEXT PRIMARY KEY, filed_at TEXT NOT NULL)`);
});
// The Jira ticket a bug was written up as (issue key, e.g. PROJ-123). Linking one also marks the bug as filed.
onOpen(() => {
  db.exec(`CREATE TABLE IF NOT EXISTS bug_jira (test_case_id TEXT PRIMARY KEY, issue_key TEXT NOT NULL, linked_at TEXT NOT NULL)`);
});

// ---- Bug & blocked history ----
// case_issues: one persistent record per (test case, kind). It is never deleted: when a bug is fixed or a blocker is
//   lifted it moves to Resolved (and comes back if it regresses), so the story of a case stays on file.
// case_events: append-only ledger of everything that happened to a case (opened, reopened, resolved, reclassified,
//   manual corrections, notes, ticket marks). SQLite triggers refuse UPDATE/DELETE on both tables.
onOpen(() => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS case_issues (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    test_case_id TEXT NOT NULL,
    kind TEXT NOT NULL,              -- Bug | Blocked
    status TEXT NOT NULL,            -- Open | Resolved | Reclassified (tester says: not a bug)
    first_run_id INTEGER, first_seen_at TEXT NOT NULL,
    last_run_id INTEGER,  last_seen_at TEXT NOT NULL,
    occurrences INTEGER NOT NULL DEFAULT 1,   -- runs in which it was seen
    reopen_count INTEGER NOT NULL DEFAULT 0,
    resolved_run_id INTEGER, resolved_at TEXT, resolution TEXT,
    summary TEXT NOT NULL DEFAULT '', -- latest failure line / blocked reason
    filed_at TEXT,                    -- ticket created
    UNIQUE (test_case_id, kind)
  );
  CREATE TABLE IF NOT EXISTS case_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    test_case_id TEXT NOT NULL,
    kind TEXT,                        -- Bug | Blocked | NULL for case-level events
    type TEXT NOT NULL,               -- opened | reopened | resolved | reclassified | override | override_reset | note | ticket_filed | ticket_unfiled | jira_linked | jira_unlinked | created | edited
    run_id INTEGER,
    at TEXT NOT NULL,
    from_status TEXT, to_status TEXT,
    detail TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_case_events_case ON case_events (test_case_id, id);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TRIGGER IF NOT EXISTS case_events_no_delete BEFORE DELETE ON case_events BEGIN SELECT RAISE(ABORT, 'case_events is a permanent history'); END;
  CREATE TRIGGER IF NOT EXISTS case_events_no_update BEFORE UPDATE ON case_events BEGIN SELECT RAISE(ABORT, 'case_events is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS case_issues_no_delete BEFORE DELETE ON case_issues BEGIN SELECT RAISE(ABORT, 'case_issues is a permanent history'); END;
  `);
});

// "Checked" mark for the Blocked tab: the tester has looked at this result. Tied to the run, so a new run needs a new check.
onOpen(() => {
  db.exec(`CREATE TABLE IF NOT EXISTS case_reviewed (test_case_id TEXT PRIMARY KEY, run_id INTEGER NOT NULL, reviewed_at TEXT NOT NULL)`);
});

// A skipped test is not a pass: it is recorded as Blocked, with the skip reason as the comment.
onOpen(() => {
  db.exec(`UPDATE results SET status='Blocked' WHERE status='Skipped'`);
});

// Optional human-readable title of a user story (the workbook's Requirements column only holds codes like SL-001).
onOpen(() => {
  db.exec(`CREATE TABLE IF NOT EXISTS story_titles (code TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL)`);
});

// The tester's own write-up of a user story (instead of Jira), keyed by the same code as Requirement IDs. The title stays in
// story_titles so QA Updates and this page share it. criteria = JSON [{ n, text, changed_at }]: AC numbers are never reused
// (next_ac only grows), so a case that says "SL-002/AC3" keeps pointing at the same criterion. Every edit goes to
// user_story_changes, which is append-only like the bug/blocked history.
onOpen(() => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS user_stories (
    code TEXT PRIMARY KEY, story TEXT NOT NULL DEFAULT '', criteria TEXT NOT NULL DEFAULT '[]', next_ac INTEGER NOT NULL DEFAULT 1,
    in_scope TEXT NOT NULL DEFAULT '', out_scope TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'Draft', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS user_story_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL, field TEXT NOT NULL,
    old_value TEXT, new_value TEXT, reason TEXT NOT NULL DEFAULT '', at TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS user_story_changes_no_delete BEFORE DELETE ON user_story_changes BEGIN SELECT RAISE(ABORT, 'user_story_changes is a permanent history'); END;
  CREATE TRIGGER IF NOT EXISTS user_story_changes_no_update BEFORE UPDATE ON user_story_changes BEGIN SELECT RAISE(ABORT, 'user_story_changes is a permanent history'); END;
  `);
});

// Sprints (server/sprints.ts): the Jira board's sprint calendar, and per story its sprint trail (JSON [{ sprint, carried,
// from, at, by }]) plus board_sprints = the open board sprints it was on at the last sync (NULL = never synced).
onOpen(() => {
  db.exec(`CREATE TABLE IF NOT EXISTS sprints (name TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT '', start_date TEXT NOT NULL DEFAULT '', end_date TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL)`);
});
onOpen(() => {
  const storyColumns = new Set((db.prepare('PRAGMA table_info(user_stories)').all() as { name: string }[]).map((c) => c.name));
  if (!storyColumns.has('sprints')) db.exec(`ALTER TABLE user_stories ADD COLUMN sprints TEXT NOT NULL DEFAULT '[]'`);
  if (!storyColumns.has('board_sprints')) db.exec(`ALTER TABLE user_stories ADD COLUMN board_sprints TEXT`);
  // jira_key = the story's Jira issue (e.g. PROJ-42) when its code (the BRD code) is not the ticket's: the sprint sync then
  // follows that issue instead of looking for "[CODE]" in issue summaries. Empty = not linked.
  if (!storyColumns.has('jira_key')) db.exec(`ALTER TABLE user_stories ADD COLUMN jira_key TEXT NOT NULL DEFAULT ''`);
  // parent_code = the story code a ticket story belongs to: a follow-up Jira ticket of an existing story (e.g. PROJ-212 of
  // TR-003) gets its own row, keyed by the ticket, that shows the parent's code. Its criteria share the parent's AC numbers
  // (next_ac of the parent), so test cases keep linking to "TR-003/AC12". Empty = a story of its own.
  if (!storyColumns.has('parent_code')) db.exec(`ALTER TABLE user_stories ADD COLUMN parent_code TEXT NOT NULL DEFAULT ''`);
  // One story per Jira ticket, keyed by the ticket (PROJ-40). brd_code = the code(s) in the ticket's title, which several tickets
  // can share (PROJ-40, PROJ-42 and PROJ-43 are all SL-004). aliases = older story codes of this row (SL-007): test cases still
  // using one in their Requirement IDs link to this story (server/story-refs.ts).
  if (!storyColumns.has('brd_code')) db.exec(`ALTER TABLE user_stories ADD COLUMN brd_code TEXT NOT NULL DEFAULT ''`);
  if (!storyColumns.has('aliases')) db.exec(`ALTER TABLE user_stories ADD COLUMN aliases TEXT NOT NULL DEFAULT ''`);
});

// Test cases moved to the trash (soft delete): the case, its ID and all of its history stay on file, but it is left out of
// the lists, runs, reports and the exported workbook until it is restored. IDs are never reused or renumbered.
onOpen(() => {
  db.exec(`CREATE TABLE IF NOT EXISTS trashed_cases (test_case_id TEXT PRIMARY KEY, reason TEXT NOT NULL, deleted_at TEXT NOT NULL)`);
});
// Locked test cases (padlock in the dashboard) are left out of every run until they are unlocked.
onOpen(() => {
  db.exec(`CREATE TABLE IF NOT EXISTS locked_cases (test_case_id TEXT PRIMARY KEY, locked_at TEXT NOT NULL)`);
});
export const NOT_TRASHED = (col: string) => `${col} NOT IN (SELECT test_case_id FROM trashed_cases)`;

// Two tracks of runs: 'sit' (the case statuses, Bugs / Blocked, the Test Report) and 'regression' (its own runs, counter
// reg_no = Regression #1, #2..., statuses and issues; see server/regression.ts). Runs from before this are all SIT.
onOpen(() => {
  const runColumns = new Set((db.prepare('PRAGMA table_info(runs)').all() as { name: string }[]).map((c) => c.name));
  if (!runColumns.has('track')) db.exec(`ALTER TABLE runs ADD COLUMN track TEXT NOT NULL DEFAULT 'sit'`);
  if (!runColumns.has('reg_no')) db.exec(`ALTER TABLE runs ADD COLUMN reg_no INTEGER`);
});
export type Track = 'sit' | 'regression' | 'e2e' | 'sanity' | 'uam'; // 'e2e' / 'sanity' = scenario suite runs (server/suite.ts), 'uam' = Access tab runs (server/uam.ts)
export const SIT_RUNS = `(SELECT id FROM runs WHERE track = 'sit')`;

// The run of a track that sets a case's current status. A case left "Not Run" because its run was stopped says nothing
// about the case, so it is skipped and the case keeps the result of the run before (the cancelled run stays in the list).
export const LATEST_RUN = (col: string, track: Track = 'sit') => `(SELECT MAX(x.run_id) FROM results x JOIN runs xu ON xu.id = x.run_id
  WHERE x.test_case_id = ${col} AND xu.track = '${track}' AND NOT (x.status = 'Not Run' AND xu.status = 'cancelled'))`;

// The dashboard owns the test cases: the workbook was only the one-time source. Columns the first import skipped
// (Environment, Defect IDs) and the time of the last edit are kept here too, so the export needs nothing else.
onOpen(() => {
  const caseColumns = new Set((db.prepare('PRAGMA table_info(test_cases)').all() as { name: string }[]).map((c) => c.name));
  for (const [col, def] of [['environment', "TEXT NOT NULL DEFAULT ''"], ['defect_ids', "TEXT NOT NULL DEFAULT ''"], ['updated_at', 'TEXT']]) {
    if (!caseColumns.has(col)) db.exec(`ALTER TABLE test_cases ADD COLUMN ${col} ${def}`);
  }
});
