import { spawn, spawnSync, ChildProcess, SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfig, workingDir } from './config';

// ---- locating the official Claude Code CLI ----

export interface CliLocation { path: string; source: 'settings' | 'env' | 'PATH' | 'install location' }

let npmPrefixCache: string | null | undefined;
function npmGlobalBin(): string | null {
  if (npmPrefixCache !== undefined) return npmPrefixCache;
  try {
    const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['config', 'get', 'prefix'], { encoding: 'utf8', timeout: 8000, shell: process.platform === 'win32' });
    const prefix = r.stdout?.trim();
    npmPrefixCache = prefix ? (process.platform === 'win32' ? prefix : path.join(prefix, 'bin')) : null;
  } catch { npmPrefixCache = null; }
  return npmPrefixCache;
}

const exeNames = () => (process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude']);
const isFile = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/** Finds the CLI: Settings override, CLAUDE_CODE_PATH, PATH, then the official installers' default locations. */
export function locateCli(): CliLocation | null {
  const configured = getConfig().cliPath;
  if (configured) return isFile(configured) ? { path: configured, source: 'settings' } : null;
  const env = process.env.CLAUDE_CODE_PATH;
  if (env && isFile(env)) return { path: env, source: 'env' };
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const n of exeNames()) if (isFile(path.join(dir, n))) return { path: path.join(dir, n), source: 'PATH' };
  }
  // Native installer -> ~/.local/bin, legacy local install -> ~/.claude/local, npm -g -> npm prefix.
  const dirs = [path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.claude', 'local'), npmGlobalBin()].filter(Boolean) as string[];
  for (const dir of dirs) for (const n of exeNames()) if (isFile(path.join(dir, n))) return { path: path.join(dir, n), source: 'install location' };
  return null;
}

/**
 * How to start the CLI without a shell: a native binary runs directly, a JS entry runs under this Node, and an npm
 * .cmd shim is resolved to the file it launches (Node refuses to spawn .cmd files without a shell).
 */
export function spawnTarget(cli: string): { command: string; prefix: string[] } {
  const ext = path.extname(cli).toLowerCase();
  if (['.js', '.cjs', '.mjs'].includes(ext)) return { command: process.execPath, prefix: [cli] };
  if (ext === '.cmd' || ext === '.bat') {
    const text = fs.readFileSync(cli, 'utf8');
    // npm shims also name "%dp0%\node.exe" (a Node bundled next to the shim, usually absent): that is the interpreter, not the target.
    const targets = [...text.matchAll(/"%dp0%\\([^"]+?\.(?:js|cjs|mjs|exe))"/gi)].map((m) => m[1]).filter((t) => !/^node\.exe$/i.test(t));
    if (!targets.length) throw new Error(`Cannot tell what ${cli} launches. Set the path to the executable in Settings.`);
    return spawnTarget(path.join(path.dirname(cli), targets[targets.length - 1]));
  }
  return { command: cli, prefix: [] };
}

export function spawnCli(args: string[], opts: SpawnOptions = {}): ChildProcess {
  const loc = locateCli();
  if (!loc) throw Object.assign(new Error('Claude Code is not installed (or not found). Open AI Integration (side menu) → Claude Code Setup Manager.'), { code: 'CLI_MISSING' });
  const t = spawnTarget(loc.path);
  return spawn(t.command, [...t.prefix, ...args], { cwd: workingDir(), windowsHide: true, ...opts, env: { ...process.env, ...(opts.env ?? {}) } });
}

export function runCli(args: string[], timeoutMs = 20000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try { child = spawnCli(args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return reject(e); }
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); stderr += `\n(timed out after ${timeoutMs / 1000}s)`; }, timeoutMs);
    child.stdout!.on('data', (d) => (stdout += d));
    child.stderr!.on('data', (d) => (stderr += d));
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

// ---- status ----

export interface AuthInfo { loggedIn: boolean; method: string; subscriptionType: string; provider: string; email: string }
export interface CliStatus {
  installed: boolean; path: string | null; source: string | null; version: string | null;
  launches: boolean; error: string | null; auth: AuthInfo | null; authError: string | null; platform: string;
}

/** Only non-secret fields of `claude auth status` are kept (no tokens, no org id); the email shows which account is signed in. */
function parseAuth(stdout: string): AuthInfo | null {
  const start = stdout.indexOf('{');
  if (start < 0) return null;
  try {
    const j = JSON.parse(stdout.slice(start));
    return { loggedIn: !!j.loggedIn, method: String(j.authMethod ?? ''), subscriptionType: String(j.subscriptionType ?? ''), provider: String(j.apiProvider ?? ''), email: String(j.email ?? '') };
  } catch { return null; }
}

let statusCache: { at: number; value: CliStatus } | null = null;
export async function cliStatus(force = false): Promise<CliStatus> {
  if (!force && statusCache && Date.now() - statusCache.at < 15000) return statusCache.value;
  const loc = locateCli();
  const base: CliStatus = { installed: !!loc, path: loc?.path ?? null, source: loc?.source ?? null, version: null, launches: false, error: null, auth: null, authError: null, platform: process.platform };
  if (!loc) {
    const cfg = getConfig().cliPath;
    base.error = cfg ? `The executable set in Settings does not exist: ${cfg}` : null;
  } else {
    try {
      const v = await runCli(['--version'], 15000);
      base.launches = v.code === 0;
      base.version = v.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
      if (!base.launches) base.error = (v.stderr || v.stdout).trim().slice(0, 500) || `Exited with code ${v.code}`;
    } catch (e) { base.error = (e as Error).message; }
    if (base.launches) {
      try {
        const a = await runCli(['auth', 'status'], 20000);
        base.auth = parseAuth(a.stdout);
        if (!base.auth) base.authError = 'This Claude Code version does not report authentication status; it is checked when the first message is sent.';
      } catch (e) { base.authError = (e as Error).message; }
    }
  }
  statusCache = { at: Date.now(), value: base };
  return base;
}
export const invalidateStatus = () => { statusCache = null; };

// ---- model discovery: asks the CLI itself (initialize handshake), so the list matches the installed version and account ----

export interface ModelInfo { value: string; displayName: string; description: string; resolvedModel?: string }
let modelCache: { at: number; models: ModelInfo[] } | null = null;
export const rememberModels = (models: ModelInfo[]) => { if (models.length) modelCache = { at: Date.now(), models }; };

export function normaliseModels(raw: unknown): ModelInfo[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((m: any) => ({ value: String(m.value), displayName: String(m.displayName ?? m.value), description: String(m.description ?? ''), resolvedModel: m.resolvedModel ? String(m.resolvedModel) : undefined }))
    .filter((m) => m.value);
}

export function discoverModels(force = false): Promise<ModelInfo[]> {
  if (!force && modelCache && Date.now() - modelCache.at < 10 * 60_000) return Promise.resolve(modelCache.models);
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnCli(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { return reject(e); }
    let buf = '', err = '', done = false;
    const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); try { child.stdin!.end(); } catch { /* closed */ } setTimeout(() => child.kill(), 2000); fn(); };
    const timer = setTimeout(() => finish(() => reject(new Error('Claude Code did not answer the model list request within 30 s'))), 30000);
    child.stdout!.on('data', (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        try {
          const m = JSON.parse(line);
          if (m.type === 'control_response' && m.response?.request_id === 'models') {
            if (m.response.subtype === 'error') return finish(() => reject(new Error(m.response.error ?? 'Model list request failed')));
            const models = normaliseModels(m.response.response?.models);
            rememberModels(models);
            return finish(() => resolve(models));
          }
        } catch { /* not JSON */ }
      }
    });
    child.stderr!.on('data', (d) => (err += d));
    child.on('error', (e) => finish(() => reject(e)));
    child.on('close', (code) => finish(() => reject(new Error(err.trim().slice(0, 500) || `Claude Code exited (${code}) before listing models. This version may not support model discovery.`))));
    child.stdin!.write(JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) + '\n');
  });
}

// ---- install / update / login: fixed, official commands only (never built from user input) ----

export interface CommandPlan { title: string; description: string; command: string; args: string[]; display: string; manual: string[] }

export function installPlan(): CommandPlan {
  if (process.platform === 'win32') {
    return {
      title: 'Install Claude Code (official Windows installer)',
      description: 'Downloads and runs the official installer script from claude.ai in PowerShell. It installs the native build for your user account only (no administrator rights needed).',
      command: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', '[Console]::OutputEncoding = [Text.Encoding]::UTF8; irm https://claude.ai/install.ps1 | iex'],
      display: 'irm https://claude.ai/install.ps1 | iex',
      manual: ['Open PowerShell', 'Run: irm https://claude.ai/install.ps1 | iex', 'Close and reopen the terminal, then run: claude --version', 'Restart the AI Terminal service so it sees the new PATH (or set the executable path in Settings).'],
    };
  }
  return {
    title: 'Install Claude Code (official installer)',
    description: 'Downloads and runs the official install script from claude.ai. It installs the native build for your user account only (no sudo needed).',
    command: 'bash', args: ['-c', 'curl -fsSL https://claude.ai/install.sh | bash'],
    display: 'curl -fsSL https://claude.ai/install.sh | bash',
    manual: ['Open a terminal', 'Run: curl -fsSL https://claude.ai/install.sh | bash', 'Open a new terminal and run: claude --version', 'Restart the AI Terminal service so it sees the new PATH (or set the executable path in Settings).'],
  };
}

export const updatePlan = (): Omit<CommandPlan, 'command' | 'args'> => ({
  title: 'Update Claude Code', description: 'Runs the CLI\'s own updater (claude update), which checks for a newer version and installs it.',
  display: 'claude update', manual: ['Run: claude update', 'If it was installed with npm: npm install -g @anthropic-ai/claude-code@latest'],
});

export const loginPlan = (): Omit<CommandPlan, 'command' | 'args'> => ({
  title: 'Log in to Claude Code', description: 'Runs the official login (claude auth login). It opens your browser to sign in with your Claude subscription; no credentials pass through this dashboard.',
  display: 'claude auth login', manual: ['Run: claude auth login', 'Sign in in the browser window that opens', 'Back here, press "Re-check"'],
});

export const logoutPlan = (): Omit<CommandPlan, 'command' | 'args'> => ({
  title: 'Log out of Claude Code', description: 'Runs the official logout (claude auth logout). Claude Code keeps one login per Windows user, so this also signs out every other Claude Code session on this laptop (terminals, IDE). The desktop app keeps its own login.',
  display: 'claude auth logout', manual: ['Run: claude auth logout', 'To use another account, run: claude auth login', 'Back here, press "Re-check"'],
});

/** Latest published version (public npm registry). Only used to tell the user whether an update exists. */
export async function latestVersion(): Promise<string | null> {
  try {
    const r = await fetch('https://registry.npmjs.org/@anthropic-ai/claude-code/latest', { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return null;
    const j: any = await r.json();
    return typeof j.version === 'string' ? j.version : null;
  } catch { return null; }
}

export function compareVersions(a: string, b: string) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}
