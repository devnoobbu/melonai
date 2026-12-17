import { useCallback, useEffect, useState } from 'react';
import { ai, AiConfig, CliStatus, Engine, ModelInfo, Op, SetupPlans } from './client';
import { OpOutput, PathEditor } from './ClaudeSetup';
import './terminal.css';

/** AI Integration (side menu, shared by every project) → Codex Setup Manager: the same install / login / update flow as Claude Code, for the Codex CLI. */
export default function CodexSetup() {
  const [cli, setCli] = useState<CliStatus | null>(null);
  const [cfg, setCfg] = useState<AiConfig | null>(null);
  const [down, setDown] = useState(false);
  const [plans, setPlans] = useState<SetupPlans | null>(null);
  const [latest, setLatest] = useState<{ latest: string | null; updateAvailable: boolean } | null>(null);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [op, setOp] = useState<Op | null>(null);
  const [confirm, setConfirm] = useState<'install' | 'update' | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const s = await ai.codexSetup(force);
      setCli(s.cli); setCfg(s.config); setDown(false);
      ai.codexPlans().then(setPlans).catch(() => {});
      if (s.cli.installed && s.cli.launches) ai.models(false, 'codex').then((r) => setModels(r.models)).catch(() => {});
    } catch { setDown(true); }
    setLoading(false);
  }, []);
  useEffect(() => { load(); }, [load]);

  // Follow a running operation's output.
  useEffect(() => {
    if (!op || op.status !== 'running') return;
    const t = setInterval(async () => {
      try {
        const s = await ai.state();
        const o = s.ops.find((x) => x.id === op.id);
        if (o) { setOp(o); if (o.status !== 'running') load(true); }
      } catch { /* service restarting */ }
    }, 1000);
    return () => clearInterval(t);
  }, [op, load]);

  const run = async (fn: () => Promise<Op>) => {
    setMsg(null); setConfirm(null);
    try { setOp(await fn()); } catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
  };
  const saveCfg = async (patch: Partial<AiConfig>) => {
    setMsg(null);
    try { const c = await ai.saveConfig(patch); setCfg(c); setMsg({ ok: true, text: 'Saved.' }); if (patch.codexPath !== undefined) load(true); } catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
  };

  if (down) return <div className="settings setup-mgr"><p className="muted">The AI Terminal service is not running; start it from the Claude Code Setup Manager above, then <button className="linkish" onClick={() => load(true)}>re-check</button>.</p></div>;
  if (!cli) return <div className="settings setup-mgr"><p className="muted">{loading ? 'Checking…' : ''}</p></div>;

  const ready = cli.installed && cli.launches;
  return (
    <div className="settings setup-mgr">
      <p className="muted">Codex chats in the AI Terminal drive the official OpenAI Codex CLI installed on this machine, signed in with your ChatGPT account (or the API key Codex keeps itself). No key is stored here. Pick the engine per chat with the picker next to the model.</p>

      <div className="bug-field">
        <div className="field-label">Installation</div>
        {ready ? (
          <>
            <div className="kv"><span>Status</span><span className="badge s-passed">installed · v{cli.version}</span></div>
            <div className="kv"><span>Executable</span><span className="mono small wrap">{cli.path}</span></div>
            <div className="kv"><span>Found via</span><span>{cli.source}</span></div>
          </>
        ) : cli.installed ? (
          <>
            <p><span className="badge s-failed">Codex was found but does not start.</span></p>
            <p className="mono small wrap">{cli.path}</p>
            {cli.error && <pre className="err">{cli.error}</pre>}
          </>
        ) : (
          <>
            <p><b>Codex CLI is not installed.</b> {cli.error && <span className="small fail-text">{cli.error}</span>}</p>
            {confirm !== 'install' && <button className="btn primary" disabled={op?.status === 'running'} onClick={() => setConfirm('install')}>Install Codex CLI</button>}
          </>
        )}
        {confirm === 'install' && plans && (
          <div className="confirm-box">
            <b>{plans.install.title}</b>
            <p className="small">{plans.install.description}</p>
            <p className="small">Detected platform: <b>{plans.platform}</b>. Command that will run:</p>
            <div className="n-cmd"><code>{plans.install.display}</code></div>
            <div className="bug-btns">
              <button className="btn primary" onClick={() => run(ai.codexInstall)}>Confirm and install</button>
              <button className="btn" onClick={() => setConfirm(null)}>Cancel</button>
            </div>
            <p className="muted small">Prefer to do it yourself? {plans.install.manual.join(' → ')}</p>
          </div>
        )}
        {!ready && plans && confirm !== 'install' && <p className="muted small">Manual installation: {plans.install.manual.join(' → ')}</p>}
        <details>
          <summary className="small">Use a specific executable</summary>
          <PathEditor label="Path to the codex executable (empty = auto-detect)" value={cfg?.codexPath ?? ''} onSave={(p) => saveCfg({ codexPath: p })} />
        </details>
      </div>

      {ready && (
        <div className="bug-field">
          <div className="field-label">Authentication</div>
          {cli.auth ? (
            cli.auth.loggedIn ? <div className="kv"><span>Status</span><span className="badge s-passed">logged in · {cli.auth.method}</span></div> : (
              <>
                <p><b>Codex authentication required.</b></p>
                <button className="btn primary" disabled={op?.status === 'running'} onClick={() => run(ai.codexLogin)}>Login to Codex</button>
                {plans && <p className="muted small">{plans.login.description} If no browser opens, use the link shown in the output, or run <code>codex login</code> in a terminal.</p>}
              </>
            )
          ) : <p className="muted small">{cli.authError}</p>}
          <button className="btn small-btn" onClick={() => load(true)} disabled={loading}>{loading ? 'Checking…' : 'Re-check'}</button>
        </div>
      )}

      {ready && (
        <div className="bug-field">
          <div className="field-label">Updates</div>
          <div className="kv"><span>Installed version</span><span>{cli.version ?? 'unknown'}</span></div>
          {latest && (
            <div className="kv"><span>Update status</span>
              {latest.latest ? (latest.updateAvailable ? <span className="badge s-blocked">update available: v{latest.latest}</span> : <span className="badge s-passed">up to date (latest v{latest.latest})</span>) : <span className="muted small">could not reach the registry</span>}
            </div>
          )}
          <div className="bug-btns">
            <button className="btn small-btn" onClick={() => ai.codexLatest().then(setLatest).catch((e) => setMsg({ ok: false, text: e.message }))}>Check for updates</button>
            {confirm !== 'update' && <button className="btn small-btn" disabled={op?.status === 'running'} onClick={() => setConfirm('update')}>Update Codex</button>}
          </div>
          {confirm === 'update' && plans && (
            <div className="confirm-box">
              <p className="small">{plans.update.description}</p>
              <div className="n-cmd"><code>{plans.update.display}</code></div>
              <p className="muted small">Running Codex sessions must be finished first.</p>
              <div className="bug-btns">
                <button className="btn primary small-btn" onClick={() => run(ai.codexUpdate)}>Confirm update</button>
                <button className="btn small-btn" onClick={() => setConfirm(null)}>Cancel</button>
              </div>
            </div>
          )}
        </div>
      )}

      {op && <OpOutput op={op} onInput={(t) => ai.opInput(op.id, t).catch((e) => setMsg({ ok: false, text: e.message }))} onCancel={() => ai.opCancel(op.id).catch(() => {})} />}

      {cfg && (
        <div className="bug-field">
          <div className="field-label">Preferences</div>
          <label className="pref">Engine for new chats
            <select value={cfg.defaultEngine} onChange={(e) => saveCfg({ defaultEngine: e.target.value as Engine })}>
              <option value="claude">Claude Code</option><option value="codex">Codex</option>
            </select>
          </label>
          <label className="pref">Default Codex model
            <select value={cfg.codexDefaultModel} onChange={(e) => saveCfg({ codexDefaultModel: e.target.value })}>
              <option value="">Codex default</option>
              {models.map((m) => <option key={m.value} value={m.value}>{m.displayName}</option>)}
              {cfg.codexDefaultModel && !models.some((m) => m.value === cfg.codexDefaultModel) && <option value={cfg.codexDefaultModel}>{cfg.codexDefaultModel}</option>}
            </select>
          </label>
          <p className="muted small">Permissions, automatic restarts, idle timeout and the working directory are shared with Claude Code (see above). The permission modes map to Codex approval policies and sandbox: "Ask before edits &amp; commands" = untrusted, "Auto-accept" / "Auto" = on-request in the workspace sandbox, "Plan only" = read-only sandbox.</p>
        </div>
      )}
      {msg && <p className="small" style={{ color: msg.ok ? 'var(--pass)' : 'var(--fail)' }}>{msg.text}</p>}
    </div>
  );
}
