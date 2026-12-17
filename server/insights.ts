import { db, LATEST_RUN, NOT_TRASHED } from './db';
import { automationSettings } from './automation-settings';
import { currentBugs } from './bugs';
import { listStories } from './stories';

/**
 * Insights computed from the results already stored per case per run: flaky cases, what changed between two runs,
 * and the expected duration of a run. Nothing here writes to the database.
 */

export const FLAKY_WINDOW = 10; // last N Passed/Failed results of a case
export const FLAKY_FLIPS = 2;   // Pass↔Fail changes inside the window that make a case flaky

/** case id -> Pass↔Fail flips in its last FLAKY_WINDOW SIT results (Blocked / Not Run say nothing about flakiness). */
export function flakyFlips(): Map<string, number> {
  // ponytail: reads every SIT result once per call; add a LIMIT per case (window function) if a project reaches ~1M results
  const rows = db.prepare(`
    SELECT r.test_case_id AS id, r.status FROM results r JOIN runs u ON u.id = r.run_id
    WHERE u.track = 'sit' AND r.status IN ('Passed', 'Failed') ORDER BY r.test_case_id, r.run_id DESC`).all() as { id: string; status: string }[];
  const out = new Map<string, number>();
  let id = '', seen = 0, prev = '', flips = 0;
  const flush = () => { if (id && flips) out.set(id, flips); };
  for (const r of rows) {
    if (r.id !== id) { flush(); id = r.id; seen = 0; prev = ''; flips = 0; }
    if (seen++ >= FLAKY_WINDOW) continue;
    if (prev && prev !== r.status) flips++;
    prev = r.status;
  }
  flush();
  return out;
}

type R = { id: string; status: string; ms: number | null };
const resultsOf = (runId: number) =>
  db.prepare('SELECT test_case_id AS id, status, duration_ms AS ms FROM results WHERE run_id = ?').all(runId) as R[];

/** What changed since the previous finished run of the same track: the first thing anyone asks after a run. */
export function runChanges(runId: number) {
  const run = db.prepare('SELECT track FROM runs WHERE id = ?').get(runId) as { track: string } | undefined;
  if (!run) return null;
  const prev = db.prepare(`SELECT id FROM runs WHERE track = ? AND id < ? AND status NOT IN ('running', 'cancelled') ORDER BY id DESC LIMIT 1`)
    .get(run.track, runId) as { id: number } | undefined;
  if (!prev) return { previousRunId: null, newlyFailing: [], newlyFixed: [], newCases: [], slower: [] };
  const before = new Map(resultsOf(prev.id).map((r) => [r.id, r]));
  const everRun = db.prepare(`SELECT 1 FROM results r JOIN runs u ON u.id = r.run_id WHERE u.track = ? AND r.run_id < ? AND r.test_case_id = ? LIMIT 1`);
  const out = { previousRunId: prev.id, newlyFailing: [] as string[], newlyFixed: [] as string[], newCases: [] as string[], slower: [] as { id: string; was: number; now: number }[] };
  for (const r of resultsOf(runId)) {
    const b = before.get(r.id);
    if (!b) { if (!everRun.get(run.track, runId, r.id)) out.newCases.push(r.id); continue; }
    if (r.status === 'Failed' && b.status === 'Passed') out.newlyFailing.push(r.id);
    else if (r.status === 'Passed' && ['Failed', 'Not Run', 'Blocked'].includes(b.status)) out.newlyFixed.push(r.id);
    else if (r.status === 'Passed' && b.status === 'Passed' && r.ms && b.ms && r.ms > b.ms * 1.5 && r.ms - b.ms > 2000) out.slower.push({ id: r.id, was: b.ms, now: r.ms });
  }
  return out;
}

/** Progress of a run and its expected time left, from each case's last known duration. */
export function runProgress(runId: number) {
  const rows = resultsOf(runId);
  const left = rows.filter((r) => r.status === 'Queued' || r.status === 'Running');
  const lastMs = db.prepare(`SELECT duration_ms AS ms FROM results WHERE test_case_id = ? AND duration_ms IS NOT NULL AND run_id <> ? ORDER BY run_id DESC LIMIT 1`);
  const known = left.map((r) => (lastMs.get(r.id, runId) as { ms: number } | undefined)?.ms ?? null);
  const avg = (() => { const k = known.filter((m): m is number => m !== null); return k.length ? k.reduce((a, b) => a + b, 0) / k.length : 30_000; })();
  return {
    total: rows.length,
    done: rows.length - left.length,
    current: rows.filter((r) => r.status === 'Running').map((r) => r.id),
    etaMs: Math.round(known.reduce<number>((sum, m) => sum + (m ?? avg), 0)), // ponytail: ignores time already spent on the running case
  };
}

type Level = 'red' | 'yellow' | 'green';
export interface Readiness {
  verdict: Level;
  checks: { label: string; level: Level; detail: string; where: string }[];
  numbers: { cases: number; passed: number; passPct: number; highBugs: number; bugs: number; acTotal: number; acCovered: number; flaky: number; lastRunAt: string | null };
}
const HIGH = /^(high|critical|urgent|blocker|p0|p1|1)\b/i;

/** Go / No-go for a release, from the latest results and the thresholds in Settings → Automation. */
export function readiness(): Readiness {
  const s = automationSettings();
  const cases = db.prepare(`
    SELECT t.id, t.priority, CASE WHEN o.run_id = COALESCE(r.run_id, 0) THEN o.status ELSE r.status END AS status
    FROM test_cases t
    LEFT JOIN results r ON r.test_case_id = t.id AND r.run_id = ${LATEST_RUN('t.id')}
    LEFT JOIN status_override o ON o.test_case_id = t.id
    WHERE ${NOT_TRASHED('t.id')}`).all() as { id: string; priority: string | null; status: string | null }[];
  const priority = new Map(cases.map((c) => [c.id, c.priority ?? '']));
  const passed = cases.filter((c) => c.status === 'Passed').length;
  const passPct = cases.length ? Math.round((passed / cases.length) * 1000) / 10 : 0;
  const bugs = currentBugs().filter((b) => b.status === 'Failed');
  const highBugs = bugs.filter((b) => HIGH.test(priority.get(b.id) ?? '')).length;
  const stories = listStories();
  const acTotal = stories.reduce((n, x) => n + x.acTotal, 0), acCovered = stories.reduce((n, x) => n + x.acCovered, 0);
  const flaky = [...flakyFlips().values()].filter((n) => n >= FLAKY_FLIPS).length;
  const lastRunAt = (db.prepare(`SELECT MAX(started_at) AS at FROM runs WHERE track = 'sit'`).get() as { at: string | null }).at;
  const ageH = lastRunAt ? (Date.now() - new Date(lastRunAt).getTime()) / 3_600_000 : Infinity;

  const checks: Readiness['checks'] = [
    { label: 'Pass rate', where: 'Test cases',
      level: passPct >= s.readyPassPct ? 'green' : passPct >= s.readyPassPct - 10 ? 'yellow' : 'red',
      detail: `${passPct}% passing (${passed} of ${cases.length}); target ${s.readyPassPct}%` },
    { label: 'High-priority bugs', where: 'Bugs & Blocked',
      level: highBugs <= s.readyMaxHigh ? 'green' : 'red',
      detail: `${highBugs} open High (${bugs.length} open in all); at most ${s.readyMaxHigh}` },
    { label: 'Acceptance criteria covered', where: 'Reports → User stories',
      level: !acTotal || (acCovered / acTotal) * 100 >= s.readyAcPct ? 'green' : 'yellow',
      detail: acTotal ? `${acCovered} of ${acTotal} have a test case (${Math.round((acCovered / acTotal) * 100)}%); target ${s.readyAcPct}%` : 'No acceptance criteria written yet' },
    { label: 'Flaky tests', where: 'Test cases → 🌀 Flaky',
      level: flaky ? 'yellow' : 'green', detail: flaky ? `${flaky} case(s) pass and fail in turn: their results are not reliable` : 'None' },
    { label: 'Last run', where: 'Runs',
      level: ageH === Infinity ? 'red' : ageH <= s.readyRunAgeH ? 'green' : 'yellow',
      detail: ageH === Infinity ? 'Never run' : `${ageH < 1 ? 'less than an hour' : `${Math.round(ageH)} h`} ago; at most ${s.readyRunAgeH} h` },
  ];
  const verdict: Level = checks.some((c) => c.level === 'red') ? 'red' : checks.some((c) => c.level === 'yellow') ? 'yellow' : 'green';
  return { verdict, checks, numbers: { cases: cases.length, passed, passPct, highBugs, bugs: bugs.length, acTotal, acCovered, flaky, lastRunAt } };
}
