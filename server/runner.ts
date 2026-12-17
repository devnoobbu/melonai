import { spawn, ChildProcess } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { db, dataDir, currentProject, projectRoot, NOT_TRASHED, Track, onOpen } from './db';
import { getProject } from './projects';
import { automatedIds } from './automation';
import { recordResult, backupDb } from './history';
import { recordRegressionResult } from './regression';
import { automationSettings } from './automation-settings';
import { suiteFor } from './sanity';
import { automatedIds as uamAutomatedIds } from './uam';

const ROOT = path.resolve(__dirname, '..');
const PW_CLI = path.join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js');
const REPORTER = path.join(ROOT, 'reporters', 'live-reporter.ts');
/** The current project's run screenshots (served at /artifacts). */
export const artifactsDir = () => path.join(dataDir(), 'artifacts');

// child = null while the run waits before a sign-in rerun (the run still counts as active, so nothing else starts).
// One run at a time across all projects (one browser on this laptop); each project only sees its own run as active.
let current: { project: string; runId: number; child: ChildProcess | null; cancelled: boolean; timer?: NodeJS.Timeout } | null = null;
export const activeRunId = () => (current && current.project === currentProject() ? current.runId : null);
/** The run in progress in any project (the Melon Chat's restart and auto-fix checks look at every project). */
export const runningRun = () => (current ? { project: current.project, runId: current.runId } : null);
const busy = () => {
  if (!current) return;
  if (current.project === currentProject()) throw new Error('A run is already in progress');
  const other = (() => { try { return getProject(current!.project).name; } catch { return current!.project; } })();
  throw new Error(`A run of project "${other}" is in progress. Runs take turns: start this one when it has finished.`);
};

// Failures caused by signing in to the app (SSO pages such as PingOne included), not by the case itself: worth a rerun after a pause.
const LOGIN_ERROR = /PingOne|sign(?:ed)?[ -]?in|input\[type="password"\]|input\[name="username"\]|session\.token|could not sign in/i;
const loginRetries = new Map<number, number>(); // run id -> sign-in reruns done

// Anything left "running" from a previous server process can never finish.
onOpen(() => {
  if (!(db.prepare('PRAGMA table_info(results)').all() as { name: string }[]).some((c) => c.name === 'trace')) db.exec('ALTER TABLE results ADD COLUMN trace TEXT');
  db.prepare(`UPDATE runs SET status='error', error='Server restarted during run', finished_at=? WHERE status='running'`)
    .run(new Date().toISOString());
});

/**
 * track 'regression' = a regression run, 'e2e' / 'sanity' = a scenario suite run (server/suite.ts), 'uam' = an Access tab run
 * (server/uam.ts): each has its own counter (reg_no)
 * and results that never touch the SIT statuses.
 */
export function startRun(ids: string[], scope: string, headed: boolean, track: Track = 'sit'): number {
  busy();
  if (!ids.length) throw new Error('No automated test cases selected');
  backupDb('pre-run');

  const regNo = track !== 'sit'
    ? (db.prepare(`SELECT COALESCE(MAX(reg_no), 0) + 1 AS n FROM runs WHERE track = ?`).get(track) as { n: number }).n
    : null;
  const runId = Number(
    db.prepare(`INSERT INTO runs (started_at, status, scope, headed, track, reg_no) VALUES (?, 'running', ?, ?, ?, ?)`)
      .run(new Date().toISOString(), scope, headed ? 1 : 0, track, regNo).lastInsertRowid,
  );
  const ins = db.prepare(`INSERT INTO results (run_id, test_case_id, status) VALUES (?, ?, 'Queued')`);
  ids.forEach((id) => ins.run(runId, id));
  loginRetries.set(runId, 0);
  launch(runId, ids, headed);
  return runId;
}

/**
 * Run the Failed / Blocked / Not Run cases of a finished run again, inside that same run: same run id and start
 * time, results overwritten in place. The history counts one sighting per run, so nothing is counted twice.
 */
export function rerunRun(runId: number): { count: number } {
  busy();
  const run = db.prepare('SELECT status, headed, track FROM runs WHERE id=?').get(runId) as { status: string; headed: number; track: Track } | undefined;
  if (!run) throw new Error('Run not found');
  if (run.status === 'running') throw new Error('This run is still in progress');
  const auto = new Set(
    (db.prepare(`SELECT test_case_id AS id FROM results WHERE run_id=? AND status IN ('Failed','Blocked','Skipped','Not Run')`).all(runId) as { id: string }[]).map((r) => r.id),
  );
  // Skip cases that were trashed, locked or are no longer automated since the run (E2E / Sanity: scenarios that lost their spec).
  const suiteAuto = suiteFor(run.track)?.automatedIds() ?? (run.track === 'uam' ? uamAutomatedIds() : null);
  const ids = suiteAuto ? [...auto].filter((id) => suiteAuto.has(id))
    : (db.prepare(`SELECT id FROM test_cases WHERE ${NOT_TRASHED('id')} AND id NOT IN (SELECT test_case_id FROM locked_cases)`).all() as { id: string }[])
      .map((t) => t.id).filter((id) => auto.has(id) && automatedIds().has(id));
  if (!ids.length) throw new Error('Nothing to rerun: no failed or blocked automated cases in this run');
  backupDb('pre-run');

  const q = ids.map(() => '?').join(',');
  db.prepare(`UPDATE results SET status='Queued', duration_ms=NULL, error=NULL, screenshot=NULL, trace=NULL WHERE run_id=? AND test_case_id IN (${q})`).run(runId, ...ids);
  db.prepare(`UPDATE runs SET status='running', finished_at=NULL, error=NULL, log = log || ? WHERE id=?`)
    .run(`\n--- Rerun of ${ids.length} failed/blocked case(s) at ${new Date().toISOString()} ---\n`, runId);
  loginRetries.set(runId, 0);
  launch(runId, ids, !!run.headed);
  return { count: ids.length };
}

/** The cases of a run that failed on the sign-in, when Settings → Automation allows another sign-in rerun. */
function loginRetryIds(runId: number, setupError: string | null): string[] {
  const s = automationSettings();
  if (!s.loginRetry || (loginRetries.get(runId) ?? 0) >= s.loginRetryMax) return [];
  const rows = db.prepare(`SELECT test_case_id AS id, status, error FROM results WHERE run_id=? AND status IN ('Failed','Blocked','Not Run')`).all(runId) as { id: string; status: string; error: string | null }[];
  return rows.filter((r) => (r.status === 'Not Run' ? !!setupError : LOGIN_ERROR.test(r.error ?? ''))).map((r) => r.id);
}

/** Pauses the run (it stays "running"), then reruns the sign-in failures inside the same run. */
function scheduleLoginRetry(runId: number, ids: string[], headed: boolean) {
  const s = automationSettings();
  const attempt = (loginRetries.get(runId) ?? 0) + 1;
  loginRetries.set(runId, attempt);
  db.prepare(`UPDATE runs SET log = log || ? WHERE id=?`).run(
    `\n--- ${ids.length} case(s) failed on the sign-in. Waiting ${s.loginRetryWaitMin} min, then rerunning them (sign-in retry ${attempt} of ${s.loginRetryMax}) ---\n`, runId);
  const timer = setTimeout(() => {
    if (current?.runId !== runId || current.cancelled) return;
    const q = ids.map(() => '?').join(',');
    db.prepare(`UPDATE results SET status='Queued', duration_ms=NULL, error=NULL, screenshot=NULL, trace=NULL WHERE run_id=? AND test_case_id IN (${q})`).run(runId, ...ids);
    db.prepare(`UPDATE runs SET log = log || ? WHERE id=?`).run(`\n--- Sign-in retry ${attempt}: rerunning ${ids.length} case(s) at ${new Date().toISOString()} ---\n`, runId);
    launch(runId, ids, headed);
  }, s.loginRetryWaitMin * 60_000);
  current = { project: currentProject(), runId, child: null, cancelled: false, timer };
}

// Tests (and AI-written specs) never see platform secrets: Jira settings and anything named like a token or key.
// Their own BASE_URL / accounts come from the project's test data (playwright.config.ts).
const PLATFORM_SECRET = /^(VITE_)?JIRA_|TOKEN|SECRET|API_?KEY/i;
const testEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !PLATFORM_SECRET.test(k)));

function launch(runId: number, ids: string[], headed: boolean) {
  const track = (db.prepare('SELECT track FROM runs WHERE id=?').get(runId) as { track: Track } | undefined)?.track ?? 'sit';
  const suite = suiteFor(track);
  suite?.clearStages(runId, ids);
  // A sign-in setup test (title starting with "authenticate") has to match the grep too, otherwise a dependency on it is filtered out.
  const grep = `(${ids.map((i) => `${i}\\b`).join('|')}|authenticate)`;
  const child = spawn(
    process.execPath,
    [PW_CLI, 'test', '--config', 'playwright.config.ts', '--grep', grep, `--reporter=list,${REPORTER}`],
    // In the project's own folder: its tests, its playwright.config.ts (which reads BASE_URL, accounts... from the test data).
    { cwd: projectRoot(), env: { ...testEnv(), HEADLESS: headed ? 'false' : 'true', FORCE_COLOR: '0', PW_OUTPUT_DIR: path.join('test-results', `run-${runId}`) } },
  );
  current = { project: currentProject(), runId, child, cancelled: false };

  const appendLog = db.prepare(`UPDATE runs SET log = log || ? WHERE id = ?`);
  const setResult = db.prepare(`UPDATE results SET status=?, duration_ms=?, error=?, screenshot=?, trace=? WHERE run_id=? AND test_case_id=?`);
  let setupError: string | null = null;

  let buf = '';
  child.stdout!.on('data', (chunk: Buffer) => {
    buf += chunk.toString();
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      const m = line.match(/^@@(\w+)@@(.*)$/);
      if (!m) { appendLog.run(line + '\n', runId); continue; }
      let p: any;
      try { p = JSON.parse(m[2]); } catch { appendLog.run(line + '\n', runId); continue; } // a broken reporter line must not crash the API
      if (m[1] === 'BEGIN') {
        db.prepare(`UPDATE results SET status='Running' WHERE run_id=? AND test_case_id=?`).run(runId, p.id);
      } else if (m[1] === 'END') {
        // Playwright wipes test-results/ on every run, so keep our own copy of the screenshot.
        let shot: string | null = null;
        if (p.screenshot && fs.existsSync(p.screenshot)) {
          const dir = path.join(artifactsDir(), `run-${runId}`);
          fs.mkdirSync(dir, { recursive: true });
          fs.copyFileSync(p.screenshot, path.join(dir, `${p.id}.png`));
          shot = `run-${runId}/${p.id}.png`;
        }
        // The Playwright trace of a failure (trace: 'retain-on-failure'), opened with one click from the dashboard.
        let trace: string | null = null;
        if (p.trace && fs.existsSync(p.trace)) {
          const dir = path.join(artifactsDir(), `run-${runId}`);
          fs.mkdirSync(dir, { recursive: true });
          fs.copyFileSync(p.trace, path.join(dir, `${p.id}.trace.zip`));
          trace = `run-${runId}/${p.id}.trace.zip`;
        }
        setResult.run(p.status, p.durationMs ?? null, p.error ?? null, shot, trace, runId, p.id);
        // E2E / Sanity scenarios have no bug / blocked ledger: their results and stages stay on their own tab.
        if (track === 'regression') recordRegressionResult(p.id, runId, p.status, p.error ?? null);
        else if (track === 'sit') recordResult(p.id, runId, p.status, p.error ?? null);
      } else if (m[1] === 'STAGE') {
        suite?.recordStage(runId, p);
      } else if (m[1] === 'SETUP_ERROR') {
        setupError = `${p.title}: ${p.error ?? 'failed'}`;
      }
    }
  });
  child.stderr!.on('data', (c: Buffer) => appendLog.run(c.toString(), runId));

  child.on('close', (code) => {
    const cancelled = current?.cancelled ?? false;
    // Cases that never produced a result (e.g. login failed) are "Not Run".
    db.prepare(`UPDATE results SET status='Not Run', error=? WHERE run_id=? AND status IN ('Queued','Running')`)
      .run(cancelled ? 'Run cancelled' : setupError, runId);
    const retry = cancelled ? [] : loginRetryIds(runId, setupError);
    if (retry.length) return scheduleLoginRetry(runId, retry, headed);
    const bad = db.prepare(`SELECT COUNT(*) c FROM results WHERE run_id=? AND status IN ('Failed','Not Run')`).get(runId) as { c: number };
    const status = cancelled ? 'cancelled' : setupError ? 'error' : bad.c > 0 || code !== 0 ? 'failed' : 'passed';
    db.prepare(`UPDATE runs SET status=?, finished_at=?, error=? WHERE id=?`).run(status, new Date().toISOString(), setupError, runId);
    current = null;
    pruneTraces();
    onRunFinished(runId);
  });
  child.on('error', (e) => appendLog.run(`spawn error: ${e.message}\n`, runId));
}

const KEEP_TRACES = 20; // runs whose traces are kept (a trace is a few MB; screenshots are kept for every run)
function pruneTraces() {
  const old = db.prepare(`SELECT run_id, test_case_id, trace FROM results WHERE trace IS NOT NULL AND run_id NOT IN (SELECT id FROM runs ORDER BY id DESC LIMIT ?)`).all(KEEP_TRACES) as { run_id: number; test_case_id: string; trace: string }[];
  for (const r of old) {
    try { fs.rmSync(path.join(artifactsDir(), r.trace), { force: true }); } catch { /* already gone */ }
    db.prepare('UPDATE results SET trace = NULL WHERE run_id = ? AND test_case_id = ?').run(r.run_id, r.test_case_id);
  }
}

/** The finished-run hook (notifications, server/schedule.ts); set once at start-up, runs inside the run's project. */
let onRunFinished: (runId: number) => void = () => {};
export const setRunFinishedHook = (fn: (runId: number) => void) => { onRunFinished = (id) => { try { fn(id); } catch (e) { console.error('Run-finished hook failed:', e); } }; };

/** The trace file of a result (path inside this project's artifacts), or null. */
export function traceFile(runId: number, caseId: string): string | null {
  const r = db.prepare('SELECT trace FROM results WHERE run_id = ? AND test_case_id = ?').get(runId, caseId) as { trace: string | null } | undefined;
  if (!r?.trace) return null;
  const file = path.join(artifactsDir(), r.trace);
  return fs.existsSync(file) ? file : null;
}

/** Opens Playwright's own trace viewer on this machine (the API only listens on 127.0.0.1). */
export function openTrace(runId: number, caseId: string): boolean {
  const file = traceFile(runId, caseId);
  if (!file) return false;
  spawn(process.execPath, [PW_CLI, 'show-trace', file], { cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true }).unref();
  return true;
}

export function cancelRun() {
  if (!current || current.project !== currentProject()) return false;
  current.cancelled = true;
  if (current.child) { current.child.kill(); return true; }
  // Waiting for a sign-in rerun: nothing is running, so close the run here.
  clearTimeout(current.timer);
  db.prepare(`UPDATE runs SET status='cancelled', finished_at=?, log = log || ? WHERE id=?`)
    .run(new Date().toISOString(), '\n--- Run stopped while waiting for the sign-in retry ---\n', current.runId);
  current = null;
  return true;
}
