import fs from 'node:fs';
import path from 'node:path';
import { db, Track, projectRoot, onOpen } from './db';

// A scenario suite: scenarios that are NOT test cases, with their own table, tab, runs (runs.track = key, runs.reg_no =
// "<label> run #n") and stage results. Two suites use it: E2E (server/e2e.ts: long journeys across modules) and Sanity
// (server/sanity.ts: a short check after each Dev deployment that the main functions still work). Scenarios never appear
// in the Test cases, Bugs / Blocked tabs, the SIT history or the Test Report. Each scenario is one Playwright test in
// tests/<dir>/ whose title starts with its ID; its stages (one per business step) are reported live by the spec
// (tests/e2e/framework/journey.ts) and kept per run in <key>_stage_results. Every edit of a scenario is kept in
// <key>_changes, which is append-only like the other histories.

type Row = Record<string, any>;
export class SuiteError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

/** Editable scenario fields (column -> label shown in the dashboard and the history). */
export const SUITE_FIELDS: Record<string, string> = {
  title: 'Title',
  area: 'Journey / area',
  objective: 'Objective',
  preconditions: 'Pre-conditions',
  test_data: 'Test data',
  stages: 'Stages',
  stage_cases: 'Stage test cases',
  expected: 'Expected end state',
  stories: 'User stories',
  known_issues: 'Known issues (expected failures)',
  priority: 'Priority',
  notes: 'Notes',
  enabled: 'Included in "Run all"',
};

const STAGE_STATUSES = ['Passed', 'Failed', 'Known bug', 'Blocked', 'Skipped'];
const now = () => new Date().toISOString();

export interface SuiteConfig {
  /** runs.track and the table prefix ('e2e' -> e2e_scenarios, e2e_changes, e2e_stage_results). */
  key: Extract<Track, 'e2e' | 'sanity'>;
  /** Scenario ID prefix: 'E2E' -> E2E-001. */
  prefix: string;
  /** Shown in messages and the export: "E2E run #3", "Sanity run #3". */
  label: string;
  /** Folder under tests/ with the specs. */
  dir: string;
}

export type Suite = ReturnType<typeof createSuite>;

export function createSuite(cfg: SuiteConfig) {
  const { key, prefix, label } = cfg;
  const T = { scenarios: `${key}_scenarios`, changes: `${key}_changes`, stages: `${key}_stage_results` };
  // The tables of this suite, in every project database when it is opened.
  onOpen(() => {
    db.exec(`
  CREATE TABLE IF NOT EXISTS ${T.scenarios} (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    area TEXT NOT NULL DEFAULT '',
    objective TEXT NOT NULL DEFAULT '',
    preconditions TEXT NOT NULL DEFAULT '',
    test_data TEXT NOT NULL DEFAULT '',
    stages TEXT NOT NULL DEFAULT '',
    expected TEXT NOT NULL DEFAULT '',
    stories TEXT NOT NULL DEFAULT '',
    known_issues TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL DEFAULT 'High',
    notes TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ${T.changes} (
    id INTEGER PRIMARY KEY AUTOINCREMENT, scenario_id TEXT NOT NULL, field TEXT NOT NULL,
    old_value TEXT, new_value TEXT, reason TEXT NOT NULL DEFAULT '', at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_${T.changes} ON ${T.changes} (scenario_id, id);
  CREATE TRIGGER IF NOT EXISTS ${T.changes}_no_delete BEFORE DELETE ON ${T.changes} BEGIN SELECT RAISE(ABORT, '${T.changes} is a permanent history'); END;
  CREATE TRIGGER IF NOT EXISTS ${T.changes}_no_update BEFORE UPDATE ON ${T.changes} BEGIN SELECT RAISE(ABORT, '${T.changes} is append-only'); END;
  CREATE TABLE IF NOT EXISTS ${T.stages} (
    run_id INTEGER NOT NULL,
    scenario_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL,              -- Passed | Failed | Known bug | Blocked | Skipped
    detail TEXT NOT NULL DEFAULT '',
    known_issue TEXT NOT NULL DEFAULT '',
    checks TEXT NOT NULL DEFAULT '[]', -- JSON [{ name, status, detail, knownIssue }]
    duration_ms INTEGER,
    at TEXT NOT NULL,
    PRIMARY KEY (run_id, scenario_id, seq)
  );
  `);
    // Renumbered scenarios: their earlier IDs with the <key>_changes id range each one was in use, JSON
    // [{ id, from, to }] (rows of <key>_changes with from <= row.id < to), and the first change row of the current ID.
    const cols = new Set((db.prepare(`PRAGMA table_info(${T.scenarios})`).all() as { name: string }[]).map((c) => c.name));
    if (!cols.has('id_history')) db.exec(`ALTER TABLE ${T.scenarios} ADD COLUMN id_history TEXT NOT NULL DEFAULT '[]'`);
    if (!cols.has('id_since')) db.exec(`ALTER TABLE ${T.scenarios} ADD COLUMN id_since INTEGER NOT NULL DEFAULT 0`);
    // One test case per stage (the export writes a row each): "### <name>" blocks with Pre-conditions: / Test data: /
    // Steps: / Expected: sections, in stage order (block n = stage n of a run). See parseStageCases in e2e-export.ts.
    if (!cols.has('stage_cases')) db.exec(`ALTER TABLE ${T.scenarios} ADD COLUMN stage_cases TEXT NOT NULL DEFAULT ''`);
  });

  const ID = new RegExp(`^${prefix}-\\d+$`);
  const idNo = (col: string) => `CAST(SUBSTR(${col}, ${prefix.length + 2}) AS INTEGER)`;
  const example = `${prefix}-001`;

  // ---- automation link ----

  const specDir = () => path.join(projectRoot(), 'tests', cfg.dir);
  const TITLE = new RegExp(`\\btest(?:\\.\\w+)?\\(\\s*['"\`](${prefix}-\\d+)\\b`, 'g');

  /** Scenarios with a spec in tests/<dir>/ whose test title starts with their ID. */
  function automatedIds(): Set<string> {
    const ids = new Set<string>();
    if (!fs.existsSync(specDir())) return ids;
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.spec\.ts$/.test(e.name)) for (const m of fs.readFileSync(p, 'utf8').matchAll(TITLE)) ids.add(m[1]);
      }
    };
    walk(specDir());
    return ids;
  }

  /** The scenarios a run takes. ids = those (automated only); scope 'all' = every automated one; default = the enabled ones. */
  function pick(body: any): { ids: string[]; scope: string } {
    const auto = automatedIds();
    if (Array.isArray(body?.ids) && body.ids.length) {
      const ids = body.ids.map(String).filter((id: string) => auto.has(id));
      if (!ids.length) throw new SuiteError('None of the selected scenarios has automation yet', 409);
      return { ids, scope: ids.length === 1 ? ids[0] : `${ids.length} selected` };
    }
    const rows = db.prepare(`SELECT id, enabled FROM ${T.scenarios} ORDER BY ${idNo('id')}`).all() as Row[];
    const all = body?.scope === 'all';
    const ids = rows.filter((r) => auto.has(r.id) && (all || r.enabled)).map((r) => r.id as string);
    if (!ids.length) throw new SuiteError(all ? `No ${label} scenario has automation yet` : 'No automated scenario is included in "Run all" (tick "Included in Run all" on a scenario)', 409);
    return { ids, scope: all ? 'All automated' : 'All included' };
  }

  // ---- stage results (written by the runner from the live reporter) ----

  function recordStage(runId: number, p: StageEvent) {
    if (!ID.test(String(p.id)) || !Number.isFinite(Number(p.seq))) return;
    const status = STAGE_STATUSES.includes(p.status) ? p.status : 'Failed';
    db.prepare(`INSERT INTO ${T.stages} (run_id, scenario_id, seq, name, status, detail, known_issue, checks, duration_ms, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, scenario_id, seq) DO UPDATE SET name=excluded.name, status=excluded.status, detail=excluded.detail,
        known_issue=excluded.known_issue, checks=excluded.checks, duration_ms=excluded.duration_ms, at=excluded.at`)
      .run(runId, p.id, Number(p.seq), String(p.name ?? '').slice(0, 300), status, String(p.detail ?? '').slice(0, 4000),
        String(p.knownIssue ?? '').slice(0, 300), JSON.stringify(Array.isArray(p.checks) ? p.checks : []).slice(0, 20000), p.durationMs ?? null, now());
  }

  /**
   * Records a run made outside the dashboard (npx playwright test --project=<dir> ...) as a finished run of this suite
   * (next run #), with its result, stages and log. Nothing is re-run. body: { scenarioId, status, startedAt, finishedAt,
   * error?, durationMs?, log?, note?, stages: StageEvent-like [{ seq, name, status, detail?, knownIssue?, checks?, durationMs? }] }.
   */
  function importRun(body: any) {
    const id = String(body?.scenarioId ?? '').trim().toUpperCase();
    if (!db.prepare(`SELECT 1 FROM ${T.scenarios} WHERE id = ?`).get(id)) throw new SuiteError(`${id || 'scenarioId'} not found`, 404);
    const status = String(body?.status ?? '');
    if (!['Passed', 'Failed', 'Blocked', 'Skipped'].includes(status)) throw new SuiteError('status must be Passed, Failed, Blocked or Skipped');
    const started = new Date(body?.startedAt), finished = new Date(body?.finishedAt);
    if (isNaN(+started) || isNaN(+finished) || finished < started) throw new SuiteError('startedAt / finishedAt must be ISO times, finishedAt after startedAt');
    const stages = Array.isArray(body?.stages) ? body.stages : [];
    if (!stages.length) throw new SuiteError('stages are required');
    if (db.prepare(`SELECT 1 FROM runs WHERE track = ? AND status = 'running'`).get(key)) throw new SuiteError(`A ${label} run is active; import after it ends`, 409);
    const note = String(body?.note ?? '').trim();
    const log = `--- Imported: run made outside the dashboard${note ? ` (${note})` : ''}; nothing was re-run ---\n${String(body?.log ?? '')}`;
    db.exec('BEGIN');
    try {
      const regNo = (db.prepare(`SELECT COALESCE(MAX(reg_no), 0) + 1 AS n FROM runs WHERE track = ?`).get(key) as Row).n;
      const runId = Number(db.prepare(`INSERT INTO runs (started_at, finished_at, status, scope, headed, track, reg_no, log) VALUES (?, ?, ?, ?, 0, ?, ?, ?)`)
        .run(started.toISOString(), finished.toISOString(), status === 'Failed' ? 'failed' : 'passed', `${id} (imported)`, key, regNo, log).lastInsertRowid);
      db.prepare(`INSERT INTO results (run_id, test_case_id, status, duration_ms, error) VALUES (?, ?, ?, ?, ?)`)
        .run(runId, id, status, Number(body?.durationMs) || +finished - +started, body?.error ? String(body.error) : null);
      for (const s of stages) recordStage(runId, { ...s, id });
      db.exec('COMMIT');
      return { runId, e2eNo: regNo };
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Before a scenario runs again inside the same run (rerun / sign-in retry): its old stages go. */
  function clearStages(runId: number, ids: string[]) {
    const del = db.prepare(`DELETE FROM ${T.stages} WHERE run_id = ? AND scenario_id = ?`);
    for (const id of ids) del.run(runId, id);
  }

  const stagesOf = (runId: number, id: string) => (db.prepare(`SELECT seq, name, status, detail, known_issue, checks, duration_ms
    FROM ${T.stages} WHERE run_id = ? AND scenario_id = ? ORDER BY seq`).all(runId, id) as Row[])
    .map((s) => ({ ...s, checks: (() => { try { return JSON.parse(s.checks); } catch { return []; } })() }));

  // ---- the tab ----

  const RUN_COUNTS = `
    (SELECT COUNT(*) FROM results WHERE run_id=u.id) AS total,
    (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status='Passed') AS passed,
    (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status='Failed') AS failed,
    (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status IN ('Blocked','Skipped')) AS blocked,
    (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status='Not Run') AS not_run`;

  const LATEST = (col: string) => `(SELECT MAX(x.run_id) FROM results x JOIN runs xu ON xu.id = x.run_id
    WHERE x.test_case_id = ${col} AND xu.track = '${key}' AND NOT (x.status = 'Not Run' AND xu.status = 'cancelled'))`;

  // e2e_no = the suite's own run number (runs.reg_no); the name is kept for both suites so the UI and tools share it.
  function overview() {
    const auto = automatedIds();
    const runs = db.prepare(`SELECT u.id, u.reg_no AS e2e_no, u.started_at, u.finished_at, u.status, u.scope, u.headed, u.error, ${RUN_COUNTS}
      FROM runs u WHERE u.track = ? ORDER BY u.id DESC LIMIT 200`).all(key) as Row[];
    const scenarios = (db.prepare(`
      SELECT s.*, r.run_id, ru.reg_no AS e2e_no, ru.started_at AS run_at, r.status AS last_status, r.error AS last_error,
        r.duration_ms, r.screenshot
      FROM ${T.scenarios} s
      LEFT JOIN results r ON r.test_case_id = s.id AND r.run_id = ${LATEST('s.id')}
      LEFT JOIN runs ru ON ru.id = r.run_id
      ORDER BY ${idNo('s.id')}`).all() as Row[])
      .map((s) => ({ ...s, enabled: !!s.enabled, automated: auto.has(s.id), stages_result: s.run_id ? stagesOf(s.run_id, s.id) : [] }));
    return { runs, scenarios, automated: scenarios.filter((s) => s.automated).length };
  }

  function runReport(runId: number) {
    const run = db.prepare(`SELECT id, reg_no AS e2e_no, started_at, finished_at, status, scope, headed, error FROM runs WHERE id = ? AND track = ?`).get(runId, key) as Row | undefined;
    if (!run) throw new SuiteError(`${label} run not found`, 404);
    const results = (db.prepare(`SELECT r.test_case_id AS id, s.title, s.area, r.status, r.error, r.duration_ms, r.screenshot
      FROM results r LEFT JOIN ${T.scenarios} s ON s.id = r.test_case_id WHERE r.run_id = ? ORDER BY ${idNo('r.test_case_id')}`).all(runId) as Row[])
      .map((r) => ({ ...r, stages: stagesOf(runId, r.id) }));
    return { run, results };
  }

  /** Every run of one scenario, newest first, with its stages. */
  function scenarioRuns(id: string) {
    return (db.prepare(`SELECT r.run_id, u.reg_no AS e2e_no, u.started_at, r.status, r.error, r.duration_ms, r.screenshot
      FROM results r JOIN runs u ON u.id = r.run_id WHERE r.test_case_id = ? AND u.track = ? ORDER BY r.run_id DESC LIMIT 30`).all(id, key) as Row[])
      .map((r) => ({ ...r, stages: stagesOf(r.run_id, id) }));
  }

  // ---- scenarios ----

  const clean = (fields: unknown) => {
    const out: Record<string, string | number> = {};
    for (const [k, v] of Object.entries((fields ?? {}) as Record<string, unknown>)) {
      if (!(k in SUITE_FIELDS)) throw new SuiteError(`Unknown field "${k}". Editable: ${Object.keys(SUITE_FIELDS).join(', ')}`);
      out[k] = k === 'enabled' ? (v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0) : String(v ?? '').replace(/\r\n/g, '\n');
    }
    return out;
  };

  function getScenario(id: string) {
    const s = db.prepare(`SELECT * FROM ${T.scenarios} WHERE id = ?`).get(id) as Row | undefined;
    if (!s) throw new SuiteError(`${id} not found`, 404);
    return { ...s, enabled: !!s.enabled, automated: automatedIds().has(id) };
  }

  const nextScenarioId = () => {
    const r = db.prepare(`SELECT MAX(${idNo('id')}) AS n FROM ${T.scenarios}`).get() as Row;
    return `${prefix}-${String((r.n ?? 0) + 1).padStart(3, '0')}`;
  };

  function createScenario(fields: unknown, reason: unknown, wantedId?: unknown) {
    const f = clean(fields);
    if (!String(f.title ?? '').trim()) throw new SuiteError('A title is required');
    const id = wantedId ? String(wantedId).trim().toUpperCase() : nextScenarioId();
    if (!ID.test(id)) throw new SuiteError(`ID must look like ${example}`);
    if (db.prepare(`SELECT 1 FROM ${T.scenarios} WHERE id = ?`).get(id)) throw new SuiteError(`${id} already exists`, 409);
    const at = now();
    const keys = Object.keys(SUITE_FIELDS);
    db.prepare(`INSERT INTO ${T.scenarios} (id, ${keys.join(', ')}, created_at, updated_at) VALUES (?, ${keys.map(() => '?').join(', ')}, ?, ?)`)
      .run(id, ...keys.map((k) => f[k] ?? (k === 'priority' ? 'High' : k === 'enabled' ? 1 : '')), at, at);
    db.prepare(`INSERT INTO ${T.changes} (scenario_id, field, old_value, new_value, reason, at) VALUES (?, ?, NULL, ?, ?, ?)`)
      .run(id, 'created', String(f.title), String(reason ?? '').trim(), at);
    return { id };
  }

  /** Change some fields; each changed field is logged with its old and new text and the reason. */
  function updateScenario(id: string, fields: unknown, reason: unknown) {
    const cur = db.prepare(`SELECT * FROM ${T.scenarios} WHERE id = ?`).get(id) as Row | undefined;
    if (!cur) throw new SuiteError(`${id} not found`, 404);
    const changes = Object.entries(clean(fields)).filter(([k, v]) => String(cur[k] ?? '') !== String(v));
    if (!changes.length) return { changed: [] as string[] };
    if (changes.some(([k, v]) => k === 'title' && !String(v).trim())) throw new SuiteError('The title cannot be empty');
    const at = now();
    db.prepare(`UPDATE ${T.scenarios} SET ${changes.map(([k]) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...changes.map(([, v]) => v), at, id);
    const log = db.prepare(`INSERT INTO ${T.changes} (scenario_id, field, old_value, new_value, reason, at) VALUES (?, ?, ?, ?, ?, ?)`);
    for (const [k, v] of changes) log.run(id, k, String(cur[k] ?? ''), String(v), String(reason ?? '').trim(), at);
    return { changed: changes.map(([k]) => k) };
  }

  type IdSpan = { id: string; from: number; to: number };
  const idHistory = (row: Row): IdSpan[] => { try { return JSON.parse(row.id_history || '[]'); } catch { return []; } };

  /** The scenario's history, including the rows written under its earlier IDs (only while it had them). */
  function scenarioChanges(id: string) {
    const row = db.prepare(`SELECT id_history, id_since FROM ${T.scenarios} WHERE id = ?`).get(id) as Row | undefined;
    const spans: IdSpan[] = [...(row ? idHistory(row) : []), { id, from: Number(row?.id_since ?? 0), to: Number.MAX_SAFE_INTEGER }];
    return db.prepare(`SELECT field, old_value, new_value, reason, at FROM ${T.changes}
      WHERE ${spans.map(() => '(scenario_id = ? AND id >= ? AND id < ?)').join(' OR ')} ORDER BY id DESC`)
      .all(...spans.flatMap((s) => [s.id, s.from, s.to]));
  }

  /**
   * Renumbers scenarios at once, e.g. { "E2E-008": "E2E-007", "E2E-007": "E2E-012" } (swaps and shifts allowed). Each
   * scenario keeps its runs and stage results (moved to the new ID) and its change history (the old ID is remembered
   * with the range of history rows it owned; <key>_changes itself is append-only and stays as written). The spec titles
   * in tests/<dir> must be renamed to the new IDs as well.
   */
  function renumberScenarios(map: unknown, reason: unknown) {
    const why = String(reason ?? '').trim();
    if (!why) throw new SuiteError('A reason is required');
    const pairs = Object.entries((map ?? {}) as Record<string, unknown>).map(([a, b]) => [a.trim().toUpperCase(), String(b).trim().toUpperCase()] as const).filter(([a, b]) => a !== b);
    if (!pairs.length) throw new SuiteError('Nothing to renumber');
    const from = new Set(pairs.map(([a]) => a));
    const to = new Set(pairs.map(([, b]) => b));
    if (to.size !== pairs.length) throw new SuiteError('Two scenarios cannot get the same ID');
    for (const [a, b] of pairs) {
      if (!ID.test(b)) throw new SuiteError(`${b}: an ID must look like ${example}`);
      if (!db.prepare(`SELECT 1 FROM ${T.scenarios} WHERE id = ?`).get(a)) throw new SuiteError(`${a} not found`, 404);
      if (!from.has(b) && db.prepare(`SELECT 1 FROM ${T.scenarios} WHERE id = ?`).get(b)) throw new SuiteError(`${b} already exists`, 409);
    }
    if (db.prepare(`SELECT 1 FROM runs WHERE track = ? AND status = 'running'`).get(key)) throw new SuiteError(`A ${label} run is active; renumber after it ends`, 409);
    const at = now();
    const tmp = (id: string) => `TMP-${id}`;
    const step = (a: string, b: string) => {
      db.prepare(`UPDATE ${T.scenarios} SET id = ? WHERE id = ?`).run(b, a);
      db.prepare(`UPDATE results SET test_case_id = ? WHERE test_case_id = ? AND run_id IN (SELECT id FROM runs WHERE track = ?)`).run(b, a, key);
      db.prepare(`UPDATE ${T.stages} SET scenario_id = ? WHERE scenario_id = ?`).run(b, a);
    };
    db.exec('BEGIN');
    try {
      // An old ID owns its history rows up to here; the rename rows below are written under the new IDs.
      const cut = Number((db.prepare(`SELECT COALESCE(MAX(id), 0) + 1 AS n FROM ${T.changes}`).get() as Row).n);
      for (const [a] of pairs) step(a, tmp(a));
      for (const [a, b] of pairs) {
        step(tmp(a), b);
        const row = db.prepare(`SELECT id_history, id_since FROM ${T.scenarios} WHERE id = ?`).get(b) as Row;
        const log = db.prepare(`INSERT INTO ${T.changes} (scenario_id, field, old_value, new_value, reason, at) VALUES (?, ?, ?, ?, ?, ?)`).run(b, 'id', a, b, why, at);
        const since = Number(log.lastInsertRowid);
        const hist = [...idHistory(row), { id: a, from: Number(row.id_since ?? 0), to: cut }];
        db.prepare(`UPDATE ${T.scenarios} SET id_history = ?, id_since = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(hist), since, at, b);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return { renumbered: pairs.map(([a, b]) => `${a} -> ${b}`) };
  }

  return {
    cfg, automatedIds, pick, recordStage, importRun, clearStages, overview, runReport, scenarioRuns,
    getScenario, createScenario, updateScenario, scenarioChanges, renumberScenarios,
  };
}

export interface StageEvent { id: string; seq: number; name: string; status: string; detail?: string; knownIssue?: string; checks?: unknown[]; durationMs?: number }
