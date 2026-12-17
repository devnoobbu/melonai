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
  model: string;              // Claude model for the review; empty = the Melon Chat default
  // Release readiness (QA Updates → Go / No-go)
  readyPassPct: number;       // Go needs at least this % of the test cases passing
  readyMaxHigh: number;       // ...and at most this many open High-priority bugs
  readyAcPct: number;         // acceptance criteria covered by a test case, below = warning
  readyRunAgeH: number;       // the last run older than this (hours) = warning
  // Scheduled run (server/schedule.ts) and the message after each finished run
  scheduleOn: boolean;
  scheduleTrack: 'sit' | 'regression' | 'e2e' | 'sanity' | 'uam';
  scheduleTime: string;       // HH:MM, this laptop's time
  scheduleDays: number[];     // 0 = Sunday ... 6 = Saturday
  webhookUrl: string;         // Teams / Slack incoming webhook; '' = no message
}

const KEY = 'automation_settings';
const DEFAULTS: AutomationSettings = {
  loginRetry: true, loginRetryWaitMin: 2, loginRetryMax: 2,
  autoReview: false, autoFix: false, maxMinutes: 30, maxAttempts: 2, rerunAfterFix: true, model: '',
  readyPassPct: 95, readyMaxHigh: 0, readyAcPct: 90, readyRunAgeH: 24,
  scheduleOn: false, scheduleTrack: 'sanity', scheduleTime: '08:00', scheduleDays: [1, 2, 3, 4, 5], webhookUrl: '',
};
const TRACKS = ['sit', 'regression', 'e2e', 'sanity', 'uam'] as const;
// Teams (incl. Power Automate workflows) and Slack incoming webhooks only: the URL is a secret, and nothing else gets run data.
const WEBHOOK = /^https:\/\/([a-z0-9-]+\.)*(webhook\.office\.com|logic\.azure\.com|powerplatform\.com|hooks\.slack\.com)\//i;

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
  if (patch.readyPassPct !== undefined) next.readyPassPct = clamp(patch.readyPassPct, 0, 100, DEFAULTS.readyPassPct);
  if (patch.readyMaxHigh !== undefined) next.readyMaxHigh = clamp(patch.readyMaxHigh, 0, 100, DEFAULTS.readyMaxHigh);
  if (patch.readyAcPct !== undefined) next.readyAcPct = clamp(patch.readyAcPct, 0, 100, DEFAULTS.readyAcPct);
  if (patch.readyRunAgeH !== undefined) next.readyRunAgeH = clamp(patch.readyRunAgeH, 1, 24 * 30, DEFAULTS.readyRunAgeH);
  if (patch.scheduleOn !== undefined) next.scheduleOn = !!patch.scheduleOn;
  if (patch.scheduleTrack !== undefined && (TRACKS as readonly string[]).includes(patch.scheduleTrack)) next.scheduleTrack = patch.scheduleTrack;
  if (patch.scheduleTime !== undefined && /^([01]\d|2[0-3]):[0-5]\d$/.test(String(patch.scheduleTime))) next.scheduleTime = String(patch.scheduleTime);
  if (Array.isArray(patch.scheduleDays)) next.scheduleDays = [...new Set(patch.scheduleDays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
  if (patch.webhookUrl !== undefined) {
    const url = String(patch.webhookUrl).trim();
    if (url && !WEBHOOK.test(url)) throw new Error('Use a Teams or Slack incoming-webhook URL (https://…webhook.office.com/…, …logic.azure.com/…, or https://hooks.slack.com/…)');
    next.webhookUrl = url;
  }
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(KEY, JSON.stringify(next));
  return next;
}
