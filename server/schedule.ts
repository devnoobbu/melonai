import { db, withProject, currentProject } from './db';
import { listProjects, getProject } from './projects';
import { automationSettings } from './automation-settings';
import { startRun, setRunFinishedHook } from './runner';
import { runChanges } from './insights';
import type { Track } from './db';

/**
 * Settings → Automation: one scheduled run per project (e.g. Sanity at 08:00 on weekdays) and a Teams / Slack message
 * after every finished run. The laptop has to be awake at that time; a slot missed by more than LATE_MS is skipped.
 */
export type Pick = () => { ids: string[]; scope: string };
const LATE_MS = 3 * 3_600_000;
const LABEL: Record<string, string> = { sit: 'SIT run', regression: 'Regression', e2e: 'E2E run', sanity: 'Sanity run', uam: 'Access run' };

const lastKey = 'schedule_last'; // the date (YYYY-MM-DD) of the last scheduled slot that was handled
const meta = (k: string) => (db.prepare('SELECT value FROM meta WHERE key = ?').get(k) as { value: string } | undefined)?.value ?? '';
const setMeta = (k: string, v: string) => db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(k, v);
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** When today's slot is (or null: not today / off). */
function slotToday(now: Date): Date | null {
  const s = automationSettings();
  if (!s.scheduleOn || !s.scheduleDays.includes(now.getDay())) return null;
  const [h, m] = s.scheduleTime.split(':').map(Number);
  const at = new Date(now); at.setHours(h, m, 0, 0);
  return at;
}

export function nextScheduledRun(): string | null {
  const s = automationSettings();
  if (!s.scheduleOn || !s.scheduleDays.length) return null;
  const now = new Date();
  for (let i = 0; i < 8; i++) {
    const d = new Date(now); d.setDate(d.getDate() + i);
    const at = slotToday(d);
    if (at && at > now && !(i === 0 && meta(lastKey) === ymd(now))) return at.toISOString();
  }
  return null;
}

export function startRunScheduler(pickers: Record<Track, Pick>) {
  const tick = () => {
    for (const p of listProjects()) {
      try {
        withProject(p.slug, () => {
          const now = new Date();
          const at = slotToday(now);
          if (!at || now < at || meta(lastKey) === ymd(now)) return;
          if (now.getTime() - at.getTime() > LATE_MS) { setMeta(lastKey, ymd(now)); return; } // laptop was asleep: skip, do not run hours late
          const track = automationSettings().scheduleTrack;
          try {
            const { ids, scope } = pickers[track]();
            const runId = startRun(ids, `Scheduled: ${scope}`, false, track);
            setMeta(lastKey, ymd(now));
            console.log(`Scheduled ${LABEL[track]} of ${p.slug} started (run #${runId})`);
          } catch (e) {
            const msg = (e as Error).message;
            if (/in progress/i.test(msg)) return; // another run is going: try again next minute
            setMeta(lastKey, ymd(now));
            console.warn(`Scheduled run of ${p.slug} not started: ${msg}`);
            notify(`⚠️ ${getProject(p.slug).name}: the scheduled ${LABEL[track]} did not start: ${msg}`).catch(() => {});
          }
        });
      } catch (e) { console.warn(`Run schedule of ${p.slug}:`, (e as Error).message); }
    }
  };
  setTimeout(tick, 20_000);
  setInterval(tick, 60_000);
  setRunFinishedHook((runId) => { notifyRun(runId).catch((e) => console.warn('Run message not sent:', (e as Error).message)); });
}

/** Posts one message to the project's Teams / Slack webhook (nothing when none is set). */
export async function notify(text: string): Promise<boolean> {
  const url = automationSettings().webhookUrl;
  if (!url) return false;
  const slack = /hooks\.slack\.com/i.test(url);
  const body = slack ? { text } : {
    text, // classic Teams connector
    type: 'message', // Teams workflow (Power Automate "When a Teams webhook request is received")
    attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { type: 'AdaptiveCard', version: '1.4', body: [{ type: 'TextBlock', text, wrap: true }] } }],
  };
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`The webhook answered ${r.status} ${r.statusText}`);
  return true;
}

async function notifyRun(runId: number) {
  if (!automationSettings().webhookUrl) return;
  const run = db.prepare('SELECT status, scope, track, reg_no, started_at, finished_at FROM runs WHERE id = ?').get(runId) as
    { status: string; scope: string; track: string; reg_no: number | null; started_at: string; finished_at: string } | undefined;
  if (!run) return;
  const c = db.prepare(`SELECT SUM(status='Passed') p, SUM(status='Failed') f, SUM(status='Blocked') b, SUM(status='Not Run') n FROM results WHERE run_id = ?`).get(runId) as Record<string, number | null>;
  const ch = runChanges(runId);
  const mins = Math.round((new Date(run.finished_at).getTime() - new Date(run.started_at).getTime()) / 60_000);
  const icon = run.status === 'passed' ? '✅' : run.status === 'cancelled' ? '⏹' : '❌';
  const lines = [
    `${icon} ${getProject(currentProject()).name}: ${LABEL[run.track] ?? 'Run'} #${run.reg_no ?? runId} ${run.status} (${run.scope}, ${mins < 1 ? 'under 1 min' : `${mins} min`})`,
    `Passed ${c.p ?? 0} · Failed ${c.f ?? 0} · Blocked ${c.b ?? 0}${c.n ? ` · Not run ${c.n}` : ''}`,
    ch?.newlyFailing.length ? `🔴 Newly failing: ${ch.newlyFailing.join(', ')}` : '',
    ch?.newlyFixed.length ? `🟢 Newly fixed: ${ch.newlyFixed.join(', ')}` : '',
  ];
  await notify(lines.filter(Boolean).join('\n'));
}
