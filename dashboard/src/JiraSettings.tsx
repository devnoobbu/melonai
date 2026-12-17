import { useEffect, useState } from 'react';
import { api, JiraBoard, JiraSettings, JiraSettingsInput } from './api';

/** Settings → Jira connection: site, login and board for the Melon Chat's "Jira board" panel and "Create in Jira" on bugs. */
export default function JiraSettingsPanel() {
  const [s, setS] = useState<JiraSettings | null>(null);
  const [f, setF] = useState({ url: '', email: '', token: '', jql: '', acField: '', boardId: '' });
  const [boards, setBoards] = useState<JiraBoard[] | null>(null);
  const [boardQ, setBoardQ] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const fill = (x: JiraSettings) => { setS(x); setF({ url: x.url, email: x.email, token: '', jql: x.jql, acField: x.acField, boardId: x.boardId }); };
  useEffect(() => { api.jiraSettings().then(fill).catch((e) => setMsg({ ok: false, text: e.message })); }, []);

  const run = async (fn: () => Promise<string>) => {
    setBusy(true); setMsg(null);
    try { setMsg({ ok: true, text: await fn() }); } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };
  const save = (patch: JiraSettingsInput, done = 'Saved to the .env file.') => run(async () => { fill(await api.saveJiraSettings(patch)); return done; });
  const test = () => run(async () => {
    const r = await api.testJira();
    return `Connected as ${r.user || 'unknown user'}.` + (r.board ? ` Board: ${r.board}.` : r.boardError ? ` Board problem: ${r.boardError}` : ' No board chosen yet.');
  });
  const findBoards = () => run(async () => { const b = await api.jiraBoards(boardQ); setBoards(b); return b.length ? `${b.length} board(s) found.` : 'No boards found for that name.'; });
  const pick = (b: JiraBoard) => { setBoards(null); save({ boardId: b.id, boardName: b.name }, `Board set to ${b.name}.`); };

  if (!s) return msg ? <p className="small fail-text">{msg.text}</p> : <p className="muted">Loading…</p>;
  const loginChanged = f.url !== s.url || f.email !== s.email || !!f.token;
  const filterChanged = f.jql !== s.jql || f.acField !== s.acField || f.boardId !== s.boardId;
  return (
    <div className="settings">
      <p className="muted">
        Link to one Jira board. The Melon Chat's <b>Jira board</b> panel lists its issues and imports a story (with its acceptance criteria) into
        User stories. The only thing ever written to Jira is a Bug you create yourself with <b>＋ Create in Jira</b> on a bug (after checking its text);
        that needs a token allowed to create issues (scoped tokens: <code>write:jira-work</code>), and the project key in <code>VITE_JIRA_PROJECT_KEY</code> fills it in. Values are stored in the <code>.env</code> file (<code>JIRA_BASE_URL</code>, <code>JIRA_EMAIL</code>,{' '}
        <code>JIRA_API_TOKEN</code>, <code>JIRA_BOARD_ID</code>…).
      </p>
      <div className="bug-field">
        <div className="field-label">Jira address {s.configured ? <span className="badge s-passed">configured</span> : <span className="badge s-not-run">not set</span>}</div>
        <input type="url" autoComplete="off" spellCheck={false} placeholder="https://yourcompany.atlassian.net" value={f.url} disabled={busy} onChange={(e) => setF({ ...f, url: e.target.value })} />
        <p className="muted small">The site address, or paste a board link: its board number is picked up too.</p>
      </div>
      <div className="bug-field">
        <div className="field-label">Email</div>
        <input type="text" name="qa-jira-email" autoComplete="off" spellCheck={false} data-lpignore="true" data-1p-ignore="true" placeholder="you@company.com"
          value={f.email} disabled={busy} onChange={(e) => setF({ ...f, email: e.target.value })} />
        <p className="muted small">Jira Cloud: the email of your Atlassian account. Jira Server / Data Center with a personal access token: leave empty.</p>
      </div>
      <div className="bug-field">
        <div className="field-label">API token {s.tokenSet ? <span className="badge s-passed">saved {s.tokenHint}</span> : <span className="badge s-not-run">not set</span>}</div>
        <input type="password" autoComplete="new-password" placeholder={s.tokenSet ? 'Leave empty to keep the current token' : 'Jira API token'} value={f.token} disabled={busy}
          onChange={(e) => setF({ ...f, token: e.target.value })} />
        <p className="muted small">Cloud: create one at id.atlassian.com → Security → API tokens. Server / Data Center: Profile → Personal access tokens.</p>
      </div>
      <div className="bug-btns" style={{ marginTop: 12 }}>
        <button className="btn primary" disabled={busy || !loginChanged} onClick={() => save({ url: f.url, email: f.email, token: f.token || undefined })}>Save</button>
        <button className="btn" disabled={busy || !s.configured} onClick={test}>Test connection</button>
        {s.tokenSet && <button className="btn danger" disabled={busy} onClick={() => save({ clearToken: true }, 'API token removed from the .env file.')}>Remove token</button>}
      </div>

      <div className="bug-field" style={{ marginTop: 16 }}>
        <div className="field-label">Board {s.boardId ? <span className="badge s-passed">{s.boardName || `#${s.boardId}`}</span> : <span className="badge s-not-run">not chosen</span>}</div>
        <div className="row-inline">
          <input placeholder="Board name (empty = all boards you can see)" value={boardQ} disabled={busy || !s.configured} onChange={(e) => setBoardQ(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && findBoards()} />
          <button className="btn small-btn" disabled={busy || !s.configured} onClick={findBoards}>Find boards</button>
        </div>
        {boards && boards.length > 0 && (
          <div className="jira-boards">
            {boards.map((b) => (
              <button key={b.id} className={`jira-board${b.id === s.boardId ? ' on' : ''}`} onClick={() => pick(b)}>
                <b>{b.name}</b><span className="muted small">#{b.id}{b.project ? ` · ${b.project}` : ''}{b.type ? ` · ${b.type}` : ''}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="bug-field">
        <div className="field-label">Board ID</div>
        <input inputMode="numeric" placeholder="e.g. 12" value={f.boardId} disabled={busy} onChange={(e) => setF({ ...f, boardId: e.target.value.replace(/\D/g, '') })} />
      </div>
      <div className="bug-field">
        <div className="field-label">Filter (JQL, optional)</div>
        <input spellCheck={false} placeholder='e.g. issuetype = Story AND sprint in openSprints()' value={f.jql} disabled={busy} onChange={(e) => setF({ ...f, jql: e.target.value })} />
        <p className="muted small">Narrows the board's issues. Empty = every issue on the board (up to 300, newest first).</p>
      </div>
      <div className="bug-field">
        <div className="field-label">Acceptance criteria field (optional)</div>
        <input spellCheck={false} placeholder="customfield_10050" value={f.acField} disabled={busy} onChange={(e) => setF({ ...f, acField: e.target.value })} />
        <p className="muted small">Only if your Jira keeps acceptance criteria in their own field. Empty = they are read from the description.</p>
      </div>
      <div className="bug-btns">
        <button className="btn primary" disabled={busy || !filterChanged} onClick={() => save({ jql: f.jql, acField: f.acField, boardId: f.boardId, ...(f.boardId !== s.boardId ? { boardName: '' } : {}) })}>Save board settings</button>
      </div>
      {msg && <p className="small" style={{ color: msg.ok ? 'var(--pass)' : 'var(--fail)' }}>{msg.text}</p>}
      <p className="muted small">
        Privacy: the dashboard only reads from Jira (your login and the filter are sent to your Jira site). The token is kept on this machine and never shown
        in the browser again after saving.
      </p>
    </div>
  );
}
