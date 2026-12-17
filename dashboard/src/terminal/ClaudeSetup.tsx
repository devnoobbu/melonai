import { useCallback, useEffect, useRef, useState } from 'react';
import { ai, AiConfig, CliStatus, ModelInfo, Op, SetupStatus, ServiceDown, qaSideStatus, startServiceFromQa, SERVICE_URL } from './client';
import { CopyButton } from './markdown';
import { PERMS } from './AiTerminal';
import './terminal.css';

type Plans = Awaited<ReturnType<typeof ai.plans>>;

export function OpOutput({ op, onInput, onCancel }: { op: Op; onInput?: (t: string) => void; onCancel?: () => void }) {
  const [text, setText] = useState('');
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [op.output]);
  const urls = [...new Set(op.output.match(/https:\/\/[^\s"'<>]+/g) ?? [])].slice(0, 3);
  return (
    <div className="op-box">
      <div className="kv"><b>{op.title}</b><span className={`badge s-${op.status === 'done' ? 'passed' : op.status === 'running' ? 'running' : 'failed'}`}>{op.status}{op.exitCode != null ? ` (exit ${op.exitCode})` : ''}</span></div>
      <pre ref={ref} className="log">{op.output || (op.status === 'running' ? 'Starting…' : '(no output)')}</pre>
      {urls.length > 0 && <p className="small">Links in the output: {urls.map((u) => <a key={u} href={u} target="_blank" rel="noreferrer" style={{ marginRight: 8 }}>{u.length > 70 ? u.slice(0, 70) + '…' : u}</a>)}</p>}
      {op.status === 'running' && (
        <div className="bug-btns">
          {op.needsInput && onInput && (
            <>
              <input className="perm-msg" placeholder="Only if the browser page shows a code: paste it here (otherwise the login finishes by itself)" value={text} onChange={(e) => setText(e.target.value)} />
              <button className="btn small-btn" disabled={!text.trim()} onClick={() => { onInput(text); setText(''); }}>Send</button>
            </>
          )}
          {onCancel && <button className="btn danger small-btn" onClick={onCancel}>Cancel</button>}
        </div>
      )}
    </div>
  );
}

/** AI Integration (side menu, shared by every project) → Claude Code Setup Manager. */
export default function ClaudeSetup() {
  const [st, setSt] = useState<SetupStatus | null>(null);
  const [down, setDown] = useState<{ cli: CliStatus | null; reachable: boolean } | null>(null);
  const [plans, setPlans] = useState<Plans | null>(null);
  const [latest, setLatest] = useState<{ latest: string | null; updateAvailable: boolean; checkedAt: string } | null>(null);
  const [op, setOp] = useState<Op | null>(null);
  const [confirm, setConfirm] = useState<'install' | 'update' | 'logout' | 'switch' | null>(null);
  const [loginAfterLogout, setLoginAfterLogout] = useState(false);
  const [cfg, setCfg] = useState<AiConfig | null>(null);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const s = await ai.setup(force);
      setSt(s); setCfg(s.config); setDown(null);
      ai.plans().then(setPlans).catch(() => {});
      if (s.cli.installed && s.cli.launches) ai.models().then((r) => setModels(r.models)).catch(() => {});
    } catch (e) {
      setSt(null);
      const q = await qaSideStatus();
      setDown({ cli: q?.cli ?? null, reachable: !(e instanceof ServiceDown) });
    }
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
    try { setOp(await fn()); return true; } catch (e) { setMsg({ ok: false, text: (e as Error).message }); return false; }
  };

  // Switch account = log out, then start the login as soon as the logout has finished.
  useEffect(() => {
    if (!loginAfterLogout || !op || op.kind !== 'logout' || op.status === 'running') return;
    setLoginAfterLogout(false);
    if (op.status === 'done') run(ai.login);
  }, [op, loginAfterLogout]);
  const logout = async (thenLogin: boolean) => { if (await run(ai.logout)) setLoginAfterLogout(thenLogin); };
  const checkUpdates = async () => { setMsg(null); try { setLatest(await ai.latest()); } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } };
  const saveCfg = async (patch: Partial<AiConfig>) => {
    setMsg(null);
    try { const c = await ai.saveConfig(patch); setCfg(c); setMsg({ ok: true, text: 'Saved.' }); if (patch.cliPath !== undefined) load(true); } catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
  };

  // ---- service not running ----
  if (!st) {
    return (
      <div className="settings setup-mgr">
        {loading && !down ? <p className="muted">Checking…</p> : <ServiceDownPanel down={down} onRetry={() => load(true)} />}
      </div>
    );
  }

  const cli = st.cli;
  const ready = cli.installed && cli.launches;
  const loggedIn = cli.auth?.loggedIn;

  return (
    <div className="settings setup-mgr">
      <p className="muted">The AI Terminal tab drives the official Claude Code CLI installed on this machine, signed in with your Claude subscription. No API key is used or stored here; Claude Code keeps its own login.</p>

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
            <p><span className="badge s-failed">Claude Code was found but does not start.</span></p>
            <p className="mono small wrap">{cli.path}</p>
            {cli.error && <pre className="err">{cli.error}</pre>}
          </>
        ) : (
          <>
            <p><b>Claude Code is not installed.</b> {cli.error && <span className="small fail-text">{cli.error}</span>}</p>
            {confirm !== 'install' && <button className="btn primary" disabled={op?.status === 'running'} onClick={() => setConfirm('install')}>Install Claude Code</button>}
          </>
        )}
        {confirm === 'install' && plans && (
          <div className="confirm-box">
            <b>{plans.install.title}</b>
            <p className="small">{plans.install.description}</p>
            <p className="small">Detected platform: <b>{plans.platform}</b>. Command that will run:</p>
            <div className="n-cmd"><code>{plans.install.display}</code></div>
            <div className="bug-btns">
              <button className="btn primary" onClick={() => run(ai.install)}>Confirm and install</button>
              <button className="btn" onClick={() => setConfirm(null)}>Cancel</button>
            </div>
            <p className="muted small">Prefer to do it yourself? {plans.install.manual.join(' → ')}</p>
          </div>
        )}
        {!ready && plans && confirm !== 'install' && <p className="muted small">Manual installation: {plans.install.manual.join(' → ')}</p>}
        <details>
          <summary className="small">Use a specific executable</summary>
          <PathEditor value={cfg?.cliPath ?? ''} onSave={(p) => saveCfg({ cliPath: p })} />
        </details>
      </div>

      {ready && (
        <div className="bug-field">
          <div className="field-label">Authentication</div>
          {cli.auth ? (
            loggedIn ? (
              <>
                <div className="kv"><span>Status</span><span className="badge s-passed">logged in · {cli.auth.method}{cli.auth.subscriptionType ? ` · ${cli.auth.subscriptionType} plan` : ''}</span></div>
                {cli.auth.email && <div className="kv"><span>Account</span><span className="mono small">{cli.auth.email}</span></div>}
                {!confirm?.match(/logout|switch/) && (
                  <div className="bug-btns">
                    <button className="btn small-btn" disabled={op?.status === 'running'} onClick={() => setConfirm('switch')}>Switch account</button>
                    <button className="btn danger small-btn" disabled={op?.status === 'running'} onClick={() => setConfirm('logout')}>Log out</button>
                  </div>
                )}
                {(confirm === 'logout' || confirm === 'switch') && (
                  <div className="confirm-box">
                    <b>{confirm === 'switch' ? 'Switch to another Claude account' : 'Log out of Claude Code'}</b>
                    <p className="small">{plans?.logout?.description ?? 'Runs claude auth logout.'}</p>
                    {confirm === 'switch' && <p className="small">After the logout, the login starts and opens your browser: sign in there with the other account. If you sign in through an email link, open it in the same browser and click Authorize; this page then updates by itself and shows the new account.</p>}
                    <p className="muted small">Claude sessions that are still working must finish first; idle ones are closed and continue with the new login on your next message.</p>
                    <div className="n-cmd"><code>{confirm === 'switch' ? 'claude auth logout → claude auth login' : 'claude auth logout'}</code></div>
                    <div className="bug-btns">
                      <button className="btn primary small-btn" onClick={() => logout(confirm === 'switch')}>{confirm === 'switch' ? 'Log out and sign in again' : 'Confirm logout'}</button>
                      <button className="btn small-btn" onClick={() => setConfirm(null)}>Cancel</button>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <>
                <p><b>Claude Code authentication required.</b></p>
                <button className="btn primary" disabled={op?.status === 'running'} onClick={() => run(ai.login)}>Login to Claude Code</button>
                {plans && <p className="muted small">{plans.login.description} If no browser opens, use the link shown in the output, or run <code>claude auth login</code> in a terminal.</p>}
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
            <button className="btn small-btn" onClick={checkUpdates}>Check for updates</button>
            {confirm !== 'update' && <button className="btn small-btn" disabled={op?.status === 'running'} onClick={() => setConfirm('update')}>Update Claude Code</button>}
          </div>
          {confirm === 'update' && plans && (
            <div className="confirm-box">
              <p className="small">{plans.update.description}</p>
              <div className="n-cmd"><code>{plans.update.display}</code></div>
              <p className="muted small">Running Claude sessions must be finished first.</p>
              <div className="bug-btns">
                <button className="btn primary small-btn" onClick={() => run(ai.update)}>Confirm update</button>
                <button className="btn small-btn" onClick={() => setConfirm(null)}>Cancel</button>
              </div>
            </div>
          )}
        </div>
      )}

      {op && <OpOutput op={op} onInput={(t) => ai.opInput(op.id, t).catch((e) => setMsg({ ok: false, text: e.message }))} onCancel={() => ai.opCancel(op.id).catch(() => {})} />}

      <div className="bug-field">
        <div className="field-label">Local service</div>
        <div className="kv"><span>AI Terminal service</span><span className="badge s-passed">running · pid {st.service.pid} · {SERVICE_URL}</span></div>
        <div className="kv"><span>Supervisor</span>{st.supervisor.running ? <span>{st.supervisor.mode === 'platform' ? 'platform mode (QA API + UI + AI Terminal)' : 'AI Terminal only'}</span> : <span className="muted small">not running — the service cannot be restarted from the UI</span>}</div>
        {st.supervisor.services.map((s) => <div key={s.name} className="kv small"><span>{s.label}</span><span>{s.status}{s.pid ? ` · pid ${s.pid}` : ''}</span></div>)}
      </div>

      {cfg && (
        <div className="bug-field">
          <div className="field-label">Preferences</div>
          <label className="pref">Default mode
            <select value={cfg.defaultMode} onChange={(e) => saveCfg({ defaultMode: e.target.value as AiConfig['defaultMode'] })}>
              <option value="qa">QA Automation</option><option value="dev">Platform Development</option>
            </select>
          </label>
          <label className="pref">Default permissions
            <select value={cfg.defaultPermissionMode} onChange={(e) => saveCfg({ defaultPermissionMode: e.target.value as AiConfig['defaultPermissionMode'] })}>
              {PERMS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
            </select>
          </label>
          <label className="check"><input type="checkbox" checked={cfg.autoRestart} onChange={(e) => saveCfg({ autoRestart: e.target.checked })} /> Let Claude restart a managed service when it is safe (otherwise every restart asks first)</label>
          <label className="check"><input type="checkbox" checked={cfg.autoContinueOnLimit} onChange={(e) => saveCfg({ autoContinueOnLimit: e.target.checked })} /> When the usage limit stops a chat, wait for the reset and continue automatically</label>
          <label className="pref">Close idle Claude processes after (minutes)
            <input type="number" min={1} max={240} defaultValue={cfg.idleMinutes} onBlur={(e) => Number(e.target.value) !== cfg.idleMinutes && saveCfg({ idleMinutes: Number(e.target.value) })} />
          </label>
          <PathEditor label="Working directory (empty = repository root)" value={cfg.workingDir} onSave={(p) => saveCfg({ workingDir: p })} />
          <p className="muted small">Stored in data/ai-terminal/config.json (git-ignored). Only preferences are stored — never credentials.</p>
        </div>
      )}
      {msg && <p className="small" style={{ color: msg.ok ? 'var(--pass)' : 'var(--fail)' }}>{msg.text}</p>}
    </div>
  );
}

export function PathEditor({ value, onSave, label = 'Path to the claude executable (empty = auto-detect)' }: { value: string; onSave: (v: string) => void; label?: string }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <label className="pref">{label}
      <div className="row-inline">
        <input value={v} onChange={(e) => setV(e.target.value)} placeholder="auto" />
        <button className="btn small-btn" disabled={v === value} onClick={() => onSave(v)}>Save</button>
      </div>
    </label>
  );
}

function ServiceDownPanel({ down, onRetry }: { down: { cli: CliStatus | null; reachable: boolean } | null; onRetry: () => void }) {
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true); setMsg(null);
    try { const r = await startServiceFromQa(); setMsg(r.message); setTimeout(onRetry, 3000); } catch (e) { setMsg((e as Error).message); }
    setBusy(false);
  };
  const cli = down?.cli;
  return (
    <>
      <div className="bug-field">
        <div className="field-label">Local AI Terminal service</div>
        <p><span className="badge s-failed">not running</span> <span className="muted small">({SERVICE_URL})</span></p>
        <p className="muted small">Install, login and update actions run through this service. Start it here or from a terminal.</p>
        <div className="bug-btns">
          <button className="btn primary" disabled={busy} onClick={start}>{busy ? 'Starting…' : 'Start AI Terminal service'}</button>
          <button className="btn" onClick={onRetry}>Re-check</button>
        </div>
        {msg && <p className="small">{msg}</p>}
        <div className="n-cmd"><code>npm run ai-terminal</code><CopyButton text="npm run ai-terminal" label="Copy command" /></div>
      </div>
      {cli && (
        <div className="bug-field">
          <div className="field-label">Claude Code CLI (checked by the QA API)</div>
          {cli.installed ? <p>Installed{cli.version ? ` · v${cli.version}` : ''} <span className="mono small">{cli.path}</span></p> : <p><b>Claude Code is not installed.</b> Start the service to install it from here.</p>}
          {cli.auth && <p>Login: {cli.auth.loggedIn ? `${cli.auth.method}${cli.auth.subscriptionType ? ` · ${cli.auth.subscriptionType}` : ''}` : <b>Claude Code authentication required.</b>}</p>}
        </div>
      )}
    </>
  );
}
