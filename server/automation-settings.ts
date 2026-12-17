import { db } from './db';

// Settings → Automation: what happens after a run by itself. Stored as one JSON value in the meta table.
export interface AutomationSettings {
  loginRetry: boolean;        // a run that failed on the sign-in waits, then reruns the cases it hit
  loginRetryWaitMin: number;  // minutes to wait before such a rerun
  loginRetryMax: number;      // reruns per run for sign-in failures
  autoReview: boolean;        // after a failed run, Claude reviews each failed case (app bug / automation issue / environment)
  autoFix: boolean;           // ...and may fix automation issues in tests/ (needs autoReview)
  maxMinutes: number;         // time limit of one review session
  maxAttempts: number;        // fix attempts per case
  rerunAfterFix: boolean;     // rerun the run's failed cases once fixes were made
  model: string;              // Claude model for the review; empty = the AI Terminal default
}

const KEY = 'automation_settings';
const DEFAULTS: AutomationSettings = {
  loginRetry: true, loginRetryWaitMin: 2, loginRetryMax: 2,
  autoReview: false, autoFix: false, maxMinutes: 30, maxAttempts: 2, rerunAfterFix: true, model: '',
};

const clamp = (v: unknown, min: number, max: number, def: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

export function automationSettings(): AutomationSettings {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(KEY) as { value: string } | undefined;
  try { return { ...DEFAULTS, ...(row ? JSON.parse(row.value) : {}) }; } catch { return { ...DEFAULTS }; }
}

export function saveAutomationSettings(patch: Partial<AutomationSettings>): AutomationSettings {
  const next = { ...automationSettings() };
  for (const k of ['loginRetry', 'autoReview', 'autoFix', 'rerunAfterFix'] as const) if (patch[k] !== undefined) next[k] = !!patch[k];
  if (patch.loginRetryWaitMin !== undefined) next.loginRetryWaitMin = clamp(patch.loginRetryWaitMin, 1, 60, DEFAULTS.loginRetryWaitMin);
  if (patch.loginRetryMax !== undefined) next.loginRetryMax = clamp(patch.loginRetryMax, 1, 5, DEFAULTS.loginRetryMax);
  if (patch.maxMinutes !== undefined) next.maxMinutes = clamp(patch.maxMinutes, 5, 120, DEFAULTS.maxMinutes);
  if (patch.maxAttempts !== undefined) next.maxAttempts = clamp(patch.maxAttempts, 1, 5, DEFAULTS.maxAttempts);
  if (patch.model !== undefined) next.model = String(patch.model).trim().slice(0, 100);
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(KEY, JSON.stringify(next));
  return next;
}
