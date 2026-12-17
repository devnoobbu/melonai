import { useEffect, useState } from 'react';
import { api, AutomationSettings } from './api';

/** A number field that saves when it loses focus (or Enter), within the server's limits. */
export function NumberField({ label, value, min, max, unit, onSave }: { label: string; value: number; min: number; max: number; unit: string; onSave: (n: number) => void }) {
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  const commit = () => { const n = Number(v); if (Number.isFinite(n) && n !== value) onSave(n); else setV(String(value)); };
  return (
    <label className="auto-num">
      <span>{label}</span>
      <input type="number" min={min} max={max} value={v} onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} />
      <span className="muted small">{unit}</span>
    </label>
  );
}

/** Settings → Automation: sign-in retry, and the auto-review / auto-fix of failed runs by Claude Code. */
export default function AutomationSettingsPanel() {
  const [s, setS] = useState<AutomationSettings | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => { api.automationSettings().then(setS).catch((e) => setMsg({ ok: false, text: e.message })); }, []);

  const save = async (patch: Partial<AutomationSettings>) => {
    setMsg(null);
    try { setS(await api.saveAutomationSettings(patch)); setMsg({ ok: true, text: 'Saved. It applies from the next run.' }); }
    catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
  };

  if (!s) return msg ? <p className="small fail-text">{msg.text}</p> : <p className="muted">Loading…</p>;
  return (
    <div className="settings">
      <div className="bug-field">
        <div className="field-label">Sign-in retry</div>
        <label className="check">
          <input type="checkbox" checked={s.loginRetry} onChange={(e) => save({ loginRetry: e.target.checked })} /> Wait and rerun cases that failed on the sign-in
        </label>
        <p className="muted small">When cases fail on signing in to the app (e.g. the login page timed out), the run pauses, then reruns only those cases inside the same run. The run shows as running while it waits; Stop ends it.</p>
        {s.loginRetry && (
          <div className="auto-nums">
            <NumberField label="Wait" value={s.loginRetryWaitMin} min={1} max={60} unit="min" onSave={(n) => save({ loginRetryWaitMin: n })} />
            <NumberField label="Retries per run" value={s.loginRetryMax} min={1} max={5} unit="max" onSave={(n) => save({ loginRetryMax: n })} />
          </div>
        )}
      </div>

      <div className="bug-field">
        <div className="field-label">Auto-review of failed runs</div>
        <label className="check">
          <input type="checkbox" checked={s.autoReview} onChange={(e) => save({ autoReview: e.target.checked })} /> Review failed cases after each run
        </label>
        <p className="muted small">
          After a run with failures, Claude Code (Melon Chat) checks each failed case and labels it: app bug, automation issue, environment or unsure.
          The report appears in Run history; the session is kept in the Melon Chat history. Nothing is filed as a bug by itself: a failed case is already listed under Bugs.
        </p>
        <label className="check">
          <input type="checkbox" checked={s.autoFix} onChange={(e) => save({ autoFix: e.target.checked })} /> Let it fix automation issues
        </label>
        <p className="muted small">
          {s.autoFix
            ? 'On: it may change files under tests/ only (selectors, page objects, moved menus), runs the fixed case to check it, and never weakens an assertion. Changes stay uncommitted with a diff in the report.'
            : 'Off: review only. Automation issues get a suggested fix in the report; no file is changed.'}
        </p>
        <div className="auto-nums">
          <NumberField label="Time limit" value={s.maxMinutes} min={5} max={120} unit="min per review" onSave={(n) => save({ maxMinutes: n })} />
          <NumberField label="Fix attempts" value={s.maxAttempts} min={1} max={5} unit="per case" onSave={(n) => save({ maxAttempts: n })} />
        </div>
        <label className="check">
          <input type="checkbox" checked={s.rerunAfterFix} onChange={(e) => save({ rerunAfterFix: e.target.checked })} /> Rerun the run's failed cases after fixes
        </label>
        <p className="muted small">
          No approval prompts: the session runs under a fixed policy. It may read the project, edit tests/, run one case at a time
          (npx playwright test … -g TC-…), the type check and the read-only QA helpers. Everything else (other folders, .env, git commit/push,
          full runs, test case edits, web access) is refused at once and listed in the report.
        </p>
      </div>

      <div className="bug-field">
        <div className="field-label">Scheduled run</div>
        <label className="check">
          <input type="checkbox" checked={s.scheduleOn} onChange={(e) => save({ scheduleOn: e.target.checked })} /> Run by itself on a schedule
        </label>
        <div className="auto-nums">
          <label className="auto-num"><span>Run</span>
            <select value={s.scheduleTrack} onChange={(e) => save({ scheduleTrack: e.target.value as AutomationSettings['scheduleTrack'] })}>
              {TRACKS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          <label className="auto-num"><span>at</span>
            <input type="time" value={s.scheduleTime} onChange={(e) => e.target.value && save({ scheduleTime: e.target.value })} />
          </label>
        </div>
        <div className="sched-days" role="group" aria-label="Days">
          {DAYS.map((d, i) => (
            <label key={d} className={'chip' + (s.scheduleDays.includes(i) ? ' on' : '')}>
              <input type="checkbox" hidden checked={s.scheduleDays.includes(i)}
                onChange={() => save({ scheduleDays: s.scheduleDays.includes(i) ? s.scheduleDays.filter((x) => x !== i) : [...s.scheduleDays, i] })} />{d}
            </label>
          ))}
        </div>
        <p className="muted small">
          {s.scheduleOn ? (s.nextScheduledRun ? `Next: ${new Date(s.nextScheduledRun).toLocaleString()}. ` : 'No day picked. ') : ''}
          Runs in the background (no browser window). This laptop and the dashboard must be on at that time; a run missed by more than 3 hours is skipped, and one that meets another run waits for it.
        </p>
      </div>

      <div className="bug-field">
        <div className="field-label">Message after each run (Teams / Slack)</div>
        <WebhookField value={s.webhookUrl} onSave={(webhookUrl) => save({ webhookUrl })} />
        <p className="muted small">
          Paste an incoming-webhook URL of a Teams channel (Workflows → "Post to a channel when a webhook request is received") or Slack.
          After every finished run of this project, it posts the result, the counts and what newly failed or got fixed. Leave empty for no message.
        </p>
      </div>

      <div className="bug-field">
        <div className="field-label">Release readiness (QA Updates)</div>
        <div className="auto-nums">
          <NumberField label="Go needs" value={s.readyPassPct} min={0} max={100} unit="% passing" onSave={(n) => save({ readyPassPct: n })} />
          <NumberField label="and at most" value={s.readyMaxHigh} min={0} max={100} unit="open High bugs" onSave={(n) => save({ readyMaxHigh: n })} />
        </div>
        <div className="auto-nums">
          <NumberField label="Warn below" value={s.readyAcPct} min={0} max={100} unit="% criteria covered" onSave={(n) => save({ readyAcPct: n })} />
          <NumberField label="Warn when the last run is older than" value={s.readyRunAgeH} min={1} max={720} unit="hours" onSave={(n) => save({ readyRunAgeH: n })} />
        </div>
        <p className="muted small">Red (No-go): pass rate more than 10 points under the target, too many High bugs, or never run. Yellow: under target, flaky tests, gaps in coverage or an old run.</p>
      </div>
      {msg && <p className="small" style={{ color: msg.ok ? 'var(--pass)' : 'var(--fail)' }}>{msg.text}</p>}
    </div>
  );
}

const TRACKS: [AutomationSettings['scheduleTrack'], string][] = [['sanity', 'Sanity'], ['sit', 'All automated test cases (SIT)'], ['regression', 'Regression suite'], ['e2e', 'E2E scenarios'], ['uam', 'Access (UAM)']];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function WebhookField({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  const [test, setTest] = useState('');
  useEffect(() => setV(value), [value]);
  const send = async () => {
    setTest('Sending…');
    try { await api.testWebhook(); setTest('Sent: check the channel.'); } catch (e) { setTest((e as Error).message); }
  };
  return (
    <div className="webhook">
      <input type="url" value={v} placeholder="https://…webhook.office.com/… or https://hooks.slack.com/…" style={{ width: '100%' }}
        onChange={(e) => setV(e.target.value)} onBlur={() => v !== value && onSave(v)} onKeyDown={(e) => e.key === 'Enter' && v !== value && onSave(v)} />
      <button className="btn small-btn" disabled={!value || v !== value} onClick={send}>Send a test message</button>
      {test && <span className="muted small"> {test}</span>}
    </div>
  );
}
