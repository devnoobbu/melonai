import { db, NOT_TRASHED, onOpen } from './db';
import { flakyFlips } from './insights';
import { automationSettings } from './automation-settings';
import { activeRunId, rerunRun } from './runner';
import { recordNote } from './history';

// Auto-review of failed runs (Settings → Automation). The QA API keeps the settings and one record per reviewed run; the
// Melon Chat service asks for the next run to review, runs a locked-down Claude session on it and posts the report back.
onOpen(() => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS auto_reviews (
    run_id INTEGER PRIMARY KEY,
    status TEXT NOT NULL,              -- queued | running | done | failed
    autofix INTEGER NOT NULL DEFAULT 0,
    requested_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
    conv_id TEXT,                      -- Melon Chat conversation with the full session
    summary TEXT NOT NULL DEFAULT '',
    cases TEXT NOT NULL DEFAULT '[]',  -- JSON [{ id, verdict, reason, evidence, fix, verified, suggestion }]
    changed_files TEXT NOT NULL DEFAULT '[]',
    diff TEXT NOT NULL DEFAULT '',
    denied TEXT NOT NULL DEFAULT '[]', -- JSON [{ tool, detail }]: what the session asked for and was refused
    cost_usd REAL, error TEXT, rerun TEXT
  )`);
});

export class AutoReviewError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export const VERDICTS = ['app-bug', 'automation-fixed', 'automation-not-fixed', 'environment', 'unsure'] as const;
const VERDICT_LABEL: Record<string, string> = {
  'app-bug': 'App bug', 'automation-fixed': 'Automation issue, fixed', 'automation-not-fixed': 'Automation issue, not fixed',
  environment: 'Environment / sign-in', unsure: 'Unsure',
};
const FRESH_MS = 3 * 60 * 60_000; // only runs that finished in the last 3 hours are picked up automatically

type Row = Record<string, any>;
const parse = (s: string, def: unknown) => { try { return JSON.parse(s); } catch { return def; } };
const view = (r: Row | undefined): Row | undefined => r && ({
  ...r, autofix: !!r.autofix, cases: parse(r.cases, []), changed_files: parse(r.changed_files, []), denied: parse(r.denied, []),
});

export const getReview = (runId: number) => view(db.prepare('SELECT * FROM auto_reviews WHERE run_id = ?').get(runId) as Row | undefined) ?? null;

/** "Review now" in Run history: queues a run whatever the auto-review setting is. */
export function queueReview(runId: number, autofix: boolean) {
  const run = db.prepare('SELECT status FROM runs WHERE id = ?').get(runId) as Row | undefined;
  if (!run) throw new AutoReviewError('Run not found', 404);
  if (run.status === 'running') throw new AutoReviewError('This run is still in progress', 409);
  if (getReview(runId)?.status === 'running') throw new AutoReviewError('This run is being reviewed right now', 409);
  db.prepare(`INSERT OR REPLACE INTO auto_reviews (run_id, status, autofix, requested_at) VALUES (?, 'queued', ?, ?)`).run(runId, autofix ? 1 : 0, new Date().toISOString());
  return getReview(runId);
}

const failedCases = (runId: number) => db.prepare(`
  SELECT r.test_case_id AS id, r.status, r.error, r.screenshot, r.trace, t.name, t.module, t.feature
  FROM results r LEFT JOIN test_cases t ON t.id = r.test_case_id
  WHERE r.run_id = ? AND r.status IN ('Failed','Not Run') AND ${NOT_TRASHED('r.test_case_id')}
  ORDER BY CAST(SUBSTR(r.test_case_id, 4) AS INTEGER)`).all(runId) as Row[];

/** For the Melon Chat: the next run to review, or null. Never while a run or another review is going on. */
export function nextReview() {
  const s = automationSettings();
  // A review whose Melon Chat session never reported back (service restarted, crash) is closed after its time limit.
  const stale = new Date(Date.now() - (s.maxMinutes + 15) * 60_000).toISOString();
  db.prepare(`UPDATE auto_reviews SET status='failed', finished_at=?, error='The review session did not report back in time (the Melon Chat may have restarted).' WHERE status='running' AND started_at < ?`)
    .run(new Date().toISOString(), stale);
  if (activeRunId() !== null) return null;
  if (db.prepare(`SELECT 1 FROM auto_reviews WHERE status = 'running'`).get()) return null;
  let pick = db.prepare(`SELECT run_id, autofix FROM auto_reviews WHERE status = 'queued' ORDER BY requested_at LIMIT 1`).get() as Row | undefined;
  if (!pick && s.autoReview) {
    const since = new Date(Date.now() - FRESH_MS).toISOString();
    const run = db.prepare(`
      SELECT u.id FROM runs u WHERE u.status IN ('failed','error') AND u.finished_at >= ? AND u.track NOT IN ('e2e','sanity','uam')
        AND u.id NOT IN (SELECT run_id FROM auto_reviews)
        AND EXISTS (SELECT 1 FROM results r WHERE r.run_id = u.id AND r.status IN ('Failed','Not Run'))
      ORDER BY u.id DESC LIMIT 1`).get(since) as Row | undefined;
    if (run) pick = { run_id: run.id, autofix: s.autoFix ? 1 : 0 };
  }
  if (!pick) return null;
  const cases = failedCases(pick.run_id);
  if (!cases.length) {
    // Nothing failed any more (e.g. rerun since): close it so it is not offered again.
    db.prepare(`INSERT OR REPLACE INTO auto_reviews (run_id, status, autofix, requested_at, finished_at, summary) VALUES (?, 'done', ?, ?, ?, 'Nothing to review: no failed cases in this run.')`)
      .run(pick.run_id, pick.autofix, new Date().toISOString(), new Date().toISOString());
    return null;
  }
  const flips = flakyFlips();
  return { runId: pick.run_id as number, autofix: !!pick.autofix, settings: s, cases: cases.map((c) => ({ ...c, flips: flips.get(c.id) ?? 0 })) };
}

export function startReview(runId: number, convId: string, autofix: boolean) {
  if (db.prepare(`SELECT 1 FROM auto_reviews WHERE status = 'running'`).get()) throw new AutoReviewError('Another review is running', 409);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO auto_reviews (run_id, status, autofix, requested_at, started_at, conv_id) VALUES (?, 'running', ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET status='running', autofix=excluded.autofix, started_at=excluded.started_at, conv_id=excluded.conv_id,
      finished_at=NULL, summary='', cases='[]', changed_files='[]', diff='', denied='[]', cost_usd=NULL, error=NULL, rerun=NULL`)
    .run(runId, autofix ? 1 : 0, now, now, convId);
  return getReview(runId);
}

const str = (v: unknown, max: number) => String(v ?? '').slice(0, max);

/** The Melon Chat's report. Every verdict also lands in the case history; fixes trigger a rerun of the run when allowed. */
export function finishReview(runId: number, b: any) {
  const cur = getReview(runId);
  if (!cur || cur.status !== 'running') throw new AutoReviewError('This review is not running', 409);
  const cases = (Array.isArray(b?.cases) ? b.cases : []).slice(0, 200).map((c: any) => ({
    id: str(c?.id, 20), verdict: (VERDICTS as readonly string[]).includes(c?.verdict) ? c.verdict : 'unsure',
    reason: str(c?.reason, 2000), evidence: str(c?.evidence, 2000), fix: str(c?.fix, 2000), verified: str(c?.verified, 40), suggestion: str(c?.suggestion, 2000),
  }));
  const fixed = cases.filter((c: any) => c.verdict === 'automation-fixed');
  const known = new Set(failedCases(runId).map((c) => c.id as string)); // before a rerun resets them to Queued
  let rerun: string | null = null;
  const s = automationSettings();
  if (b?.ok && fixed.length && s.rerunAfterFix) {
    try { rerun = `Rerun started for ${rerunRun(runId).count} case(s) after the fixes.`; } catch (e) { rerun = `Rerun not started: ${(e as Error).message}`; }
  }
  db.prepare(`UPDATE auto_reviews SET status=?, finished_at=?, summary=?, cases=?, changed_files=?, diff=?, denied=?, cost_usd=?, error=?, rerun=? WHERE run_id=?`).run(
    b?.ok ? 'done' : 'failed', new Date().toISOString(), str(b?.summary, 8000), JSON.stringify(cases),
    JSON.stringify((Array.isArray(b?.changedFiles) ? b.changedFiles : []).slice(0, 100).map((f: unknown) => str(f, 300))),
    str(b?.diff, 300_000), JSON.stringify((Array.isArray(b?.denied) ? b.denied : []).slice(0, 100).map((d: any) => ({ tool: str(d?.tool, 100), detail: str(d?.detail, 500) }))),
    Number(b?.costUsd) || null, b?.error ? str(b.error, 4000) : null, rerun, runId);
  for (const c of cases) {
    if (!known.has(c.id)) continue;
    recordNote(c.id, `Auto-review of run #${runId}: ${VERDICT_LABEL[c.verdict]}. ${c.reason}${c.fix ? `\nFix: ${c.fix}` : ''}${c.verified ? `\nVerified: ${c.verified}` : ''}`.trim());
  }
  return getReview(runId);
}
