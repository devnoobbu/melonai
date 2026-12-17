import { spawn, spawnSync, ChildProcess, SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfig, workingDir } from './config';
import { spawnTarget, CliLocation, CommandPlan, ModelInfo } from './cli';
import { redact } from './store';

// ---- locating the official OpenAI Codex CLI (npm package @openai/codex) ----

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

const exeNames = () => (process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex']);
const isFile = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/** Finds the CLI: Settings override, CODEX_CLI_PATH, PATH, then the npm global folder. */
export function locateCodex(): CliLocation | null {
  const configured = getConfig().codexPath;
  if (configured) return isFile(configured) ? { path: configured, source: 'settings' } : null;
  const env = process.env.CODEX_CLI_PATH;
  if (env && isFile(env)) return { path: env, source: 'env' };
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const n of exeNames()) if (isFile(path.join(dir, n))) return { path: path.join(dir, n), source: 'PATH' };
  }
  const dirs = [npmGlobalBin(), path.join(os.homedir(), '.local', 'bin')].filter(Boolean) as string[];
  for (const dir of dirs) for (const n of exeNames()) if (isFile(path.join(dir, n))) return { path: path.join(dir, n), source: 'install location' };
  return null;
}

export function spawnCodex(args: string[], opts: SpawnOptions = {}): ChildProcess {
  const loc = locateCodex();
  if (!loc) throw Object.assign(new Error('Codex CLI is not installed (or not found). Open AI Integration (side menu) → Codex Setup Manager.'), { code: 'CLI_MISSING' });
  const t = spawnTarget(loc.path);
  return spawn(t.command, [...t.prefix, ...args], { cwd: workingDir(), windowsHide: true, ...opts, env: { ...process.env, ...(opts.env ?? {}) } });
}

export function runCodex(args: string[], timeoutMs = 20000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try { child = spawnCodex(args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return reject(e); }
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); stderr += `\n(timed out after ${timeoutMs / 1000}s)`; }, timeoutMs);
    child.stdout!.on('data', (d) => (stdout += d));
    child.stderr!.on('data', (d) => (stderr += d));
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

// ---- status (same shape as the Claude Code status, so the UI renders both alike) ----

export interface CodexAuth { loggedIn: boolean; method: string; subscriptionType: string; provider: string }
export interface CodexStatus {
  installed: boolean; path: string | null; source: string | null; version: string | null;
  launches: boolean; error: string | null; auth: CodexAuth | null; authError: string | null; platform: string;
}

/** `codex login status` prints e.g. "Logged in using ChatGPT" / "Logged in using an API key - sk-…" / "Not logged in". Only the method is kept. */
export function parseCodexAuth(text: string, code: number | null): CodexAuth | null {
  const t = text.trim();
  if (!t) return null;
  if (/not logged in/i.test(t)) return { loggedIn: false, method: 'none', subscriptionType: '', provider: 'openai' };
  if (/logged in/i.test(t)) {
    const method = /chatgpt/i.test(t) ? 'ChatGPT' : /api key/i.test(t) ? 'API key' : 'logged in';
    return { loggedIn: true, method, subscriptionType: '', provider: 'openai' };
  }
  return code === 0 ? null : { loggedIn: false, method: 'none', subscriptionType: '', provider: 'openai' };
}

let statusCache: { at: number; value: CodexStatus } | null = null;
export async function codexStatus(force = false): Promise<CodexStatus> {
  if (!force && statusCache && Date.now() - statusCache.at < 15000) return statusCache.value;
  const loc = locateCodex();
  const base: CodexStatus = { installed: !!loc, path: loc?.path ?? null, source: loc?.source ?? null, version: null, launches: false, error: null, auth: null, authError: null, platform: process.platform };
  if (!loc) {
    const cfg = getConfig().codexPath;
    base.error = cfg ? `The executable set in Settings does not exist: ${cfg}` : null;
  } else {
    try {
      const v = await runCodex(['--version'], 15000);
      base.launches = v.code === 0;
      base.version = v.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
      if (!base.launches) base.error = redact((v.stderr || v.stdout).trim().slice(0, 500)) || `Exited with code ${v.code}`;
    } catch (e) { base.error = (e as Error).message; }
    if (base.launches) {
      try {
        const a = await runCodex(['login', 'status'], 20000);
        base.auth = parseCodexAuth(`${a.stdout}\n${a.stderr}`, a.code);
        if (!base.auth) base.authError = 'This Codex version does not report its login status; it is checked when the first message is sent.';
      } catch (e) { base.authError = (e as Error).message; }
    }
  }
  statusCache = { at: Date.now(), value: base };
  return base;
}
export const invalidateCodexStatus = () => { statusCache = null; };

// ---- models: asked from the CLI itself (app-server model/list), so the list matches the installed version and account ----

let modelCache: { at: number; models: ModelInfo[] } | null = null;
export const rememberCodexModels = (models: ModelInfo[]) => { if (models.length) modelCache = { at: Date.now(), models }; };

export function normaliseCodexModels(raw: unknown): ModelInfo[] {
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.data) ? (raw as any).data : Array.isArray((raw as any)?.models) ? (raw as any).models : [];
  return list.filter((m: any) => !m?.hidden).map((m: any) => {
    const value = String(m.model ?? m.id ?? m.slug ?? '');
    return { value, displayName: String(m.displayName ?? m.display_name ?? value), description: String(m.description ?? '') + (m.isDefault ? ' (Codex default)' : ''), resolvedModel: value };
  }).filter((m: ModelInfo) => m.value);
}

/** Codex identifies this client in its logs; the version is informative only. */
export const CLIENT_INFO = { name: 'qa_ai_terminal', title: 'QA Dashboard AI Terminal', version: '1.0.0' };

export function discoverCodexModels(force = false): Promise<ModelInfo[]> {
  if (!force && modelCache && Date.now() - modelCache.at < 10 * 60_000) return Promise.resolve(modelCache.models);
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try { child = spawnCodex(['app-server'], { stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { return reject(e); }
    let buf = '', err = '', done = false;
    const send = (o: unknown) => child.stdin!.write(JSON.stringify(o) + '\n');
    const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); try { child.stdin!.end(); } catch { /* closed */ } setTimeout(() => child.kill(), 2000); fn(); };
    const timer = setTimeout(() => finish(() => reject(new Error('Codex did not answer the model list request within 30 s'))), 30000);
    child.stdout!.on('data', (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m: any;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 'init') { send({ method: 'initialized', params: {} }); send({ id: 'models', method: 'model/list', params: { limit: 100 } }); }
        if (m.id === 'models') {
          if (m.error) return finish(() => reject(new Error(m.error.message ?? 'Model list request failed')));
          const models = normaliseCodexModels(m.result);
          rememberCodexModels(models);
          return finish(() => resolve(models));
        }
      }
    });
    child.stderr!.on('data', (d) => (err += d));
    child.on('error', (e) => finish(() => reject(e)));
    child.on('close', (code) => finish(() => reject(new Error(redact(err.trim().slice(0, 500)) || `Codex exited (${code}) before listing models. This version may not support the app-server.`))));
    send({ id: 'init', method: 'initialize', params: { clientInfo: CLIENT_INFO } });
  });
}

// ---- install / update / login: fixed, official commands only (never built from user input) ----

const npmCmd = () => (process.platform === 'win32' ? 'npm.cmd' : 'npm');

export function codexInstallPlan(): CommandPlan {
  return {
    title: 'Install Codex CLI (official npm package)',
    description: 'Installs the official OpenAI Codex CLI from the public npm registry (npm install -g @openai/codex). It installs for your user account; no administrator rights are needed with a default Node.js setup.',
    command: npmCmd(), args: ['install', '-g', '@openai/codex'],
    display: 'npm install -g @openai/codex',
    manual: ['Open a terminal', 'Run: npm install -g @openai/codex', 'Open a new terminal and run: codex --version', 'Restart the AI Terminal service so it sees the new PATH (or set the executable path in Settings).'],
  };
}

export function codexUpdatePlan(): CommandPlan {
  return {
    title: 'Update Codex CLI', description: 'Installs the latest published version of the official npm package (npm install -g @openai/codex@latest).',
    command: npmCmd(), args: ['install', '-g', '@openai/codex@latest'],
    display: 'npm install -g @openai/codex@latest', manual: ['Run: npm install -g @openai/codex@latest'],
  };
}

export const codexLoginPlan = (): Omit<CommandPlan, 'command' | 'args'> => ({
  title: 'Log in to Codex', description: 'Runs the official login (codex login). It opens your browser to sign in with your ChatGPT account; no credentials pass through this dashboard.',
  display: 'codex login', manual: ['Run: codex login', 'Sign in in the browser window that opens', 'Back here, press "Re-check"'],
});

/** npm on Windows is a .cmd file, which Node only starts through a shell; the arguments are fixed, never user input. */
export function spawnNpm(plan: CommandPlan) {
  return spawn(plan.command, plan.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
}

export async function latestCodexVersion(): Promise<string | null> {
  try {
    const r = await fetch('https://registry.npmjs.org/@openai/codex/latest', { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return null;
    const j: any = await r.json();
    return typeof j.version === 'string' ? j.version : null;
  } catch { return null; }
}
