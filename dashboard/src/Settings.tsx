import { ReactNode, useEffect, useState } from 'react';
import { api, ExportSettings } from './api';
import { Collapse } from './Collapse';
import AiSettingsPanel from './Ai';
import JiraSettingsPanel from './JiraSettings';
import AutomationSettingsPanel from './AutomationSettings';
import BackupSettingsPanel from './BackupSettings';
import ClaudeSetup from './terminal/ClaudeSetup';
import CodexSetup from './terminal/CodexSetup';

/** One Settings section: a header that expands / collapses its body (collapsed by default). */
function Section({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section className={`set-sec${open ? ' open' : ''}`}>
      <button className="set-sec-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`turn${open ? ' on' : ''}`}>▸</span>
        <span className="set-sec-title">{title}</span>
        <span className="muted small set-sec-hint">{hint}</span>
      </button>
      <Collapse open={open}><div className="set-sec-body">{children}</div></Collapse>
    </section>
  );
}

/** Settings → Export results: who the workbook says executed the cases, and whether automation details appear. */
function ExportSettingsPanel() {
  const [s, setS] = useState<ExportSettings | null>(null);
  const [name, setName] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => { api.exportSettings().then((x) => { setS(x); setName(x.executedBy); }).catch((e) => setMsg({ ok: false, text: e.message })); }, []);

  const save = async (patch: Partial<ExportSettings>) => {
    setMsg(null);
    try { const x = await api.saveExportSettings(patch); setS(x); setName(x.executedBy); setMsg({ ok: true, text: 'Saved. The next export uses it.' }); }
    catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
  };

  if (!s) return msg ? <p className="small fail-text">{msg.text}</p> : <p className="muted">Loading…</p>;
  return (
    <div className="settings">
      <p className="muted">How the exported test case sheet (⬇ Export results) shows each execution. Run history, bugs and blocked history in the dashboard keep every automation detail either way.</p>
      <div className="bug-field">
        <div className="field-label">Executed By</div>
        <div className="row-inline">
          {/* A plain name, not an account field: keep the browser and password managers from suggesting emails. */}
          <input type="text" name="qa-executed-by" autoComplete="off" spellCheck={false} data-lpignore="true" data-1p-ignore="true" data-form-type="other"
            placeholder={s.automationFootprint ? 'Automated (Playwright)' : 'e.g. Vir'} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
          <button className="btn small-btn" disabled={name.trim() === s.executedBy} onClick={() => save({ executedBy: name })}>Save</button>
        </div>
        <p className="muted small">Written in the Executed By column of every executed case. Empty = {s.automationFootprint ? '“Automated (Playwright)”' : 'left blank'}.</p>
      </div>
      <div className="bug-field">
        <label className="check">
          <input type="checkbox" checked={s.automationFootprint} onChange={(e) => save({ automationFootprint: e.target.checked })} /> Include automation details in the export
        </label>
        <p className="muted small">
          {s.automationFootprint
            ? 'On: Notes/Comments also get the case notes (e.g. “Scenario: TS-101”), “Blocked: …” prefixes and “Automated run #N”.'
            : 'Off: Notes/Comments hold only your comment (or the blocked reason when there is no comment) — no scenario tags or run numbers.'}
        </p>
      </div>
      <div className="bug-field">
        <div className="field-label">RTM</div>
        <label className="check">
          <input type="checkbox" checked={s.rtmRemarks} onChange={(e) => save({ rtmRemarks: e.target.checked })} /> Include Remarks in the RTM
        </label>
        <p className="muted small">
          {s.rtmRemarks
            ? 'On: the QA Remarks column gets the pass count and the failed / blocked cases with their reasons.'
            : 'Off: the QA Remarks column is left empty. Test Case No., Test Case details and Compliance Level are still filled.'}
        </p>
      </div>
      {msg && <p className="small" style={{ color: msg.ok ? 'var(--pass)' : 'var(--fail)' }}>{msg.text}</p>}
    </div>
  );
}

export default function SettingsPage() {
  return (
    <div className="settings-page">
      <Section title="Automation" hint="Sign-in retry, auto-review and auto-fix of failed runs"><AutomationSettingsPanel /></Section>
      <Section title="Export results" hint="Executed By name, automation details, RTM remarks"><ExportSettingsPanel /></Section>
      <Section title="Backup" hint="Back up the QA data to a local folder and Google Drive, by hand or on a schedule"><BackupSettingsPanel /></Section>
      <Section title="Jira connection" hint="Read-only link to a Jira board for the AI Terminal's Jira board panel"><JiraSettingsPanel /></Section>
      <Section title="AI assistant (OpenAI)" hint="API key and model for “Analyse bug / blocked”"><AiSettingsPanel /></Section>
      <Section title="AI Integration → Claude Code Setup Manager" hint="Install, login, updates and preferences of the AI Terminal"><ClaudeSetup /></Section>
      <Section title="AI Integration → Codex Setup Manager" hint="Install, login and updates of the OpenAI Codex CLI; engine for new chats"><CodexSetup /></Section>
    </div>
  );
}
