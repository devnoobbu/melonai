import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Everything the AI Terminal keeps lives in data/ai-terminal (git-ignored), never in the QA database.
// AI_TERMINAL_DATA_DIR moves it elsewhere (the tests use a temporary folder so they never touch real data).
export const REPO_ROOT = path.resolve(__dirname, '..');
export const AI_DIR = process.env.AI_TERMINAL_DATA_DIR ? path.resolve(process.env.AI_TERMINAL_DATA_DIR) : path.join(REPO_ROOT, 'data', 'ai-terminal');
export const CONV_DIR = path.join(AI_DIR, 'conversations');
export const RUNTIME_DIR = path.join(AI_DIR, 'runtime');
export const LOG_DIR = path.join(AI_DIR, 'logs');
for (const d of [AI_DIR, CONV_DIR, RUNTIME_DIR, LOG_DIR]) fs.mkdirSync(d, { recursive: true });

// Melon QA projects (server/projects.ts): projects/<slug>/ with project.json; each keeps its chats and Project knowledge in
// projects/<slug>/data/ai-terminal. A chat without a project (older ones, the tests) stays in AI_DIR.
export const PROJECTS_DIR = path.join(REPO_ROOT, 'projects');
export const isProject = (slug: unknown): slug is string => typeof slug === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(slug) && fs.existsSync(path.join(PROJECTS_DIR, slug, 'project.json'));
export const projectAiDir = (slug: string) => (slug ? path.join(PROJECTS_DIR, slug, 'data', 'ai-terminal') : AI_DIR);
export const projectSlugs = () => { try { return fs.readdirSync(PROJECTS_DIR).filter(isProject); } catch { return []; } };
/** A project's name and the application it tests (from project.json and its .env). */
export function projectInfoOf(slug: string): { slug: string; name: string; appName: string; appDescription: string } {
  const env = (key: string) => { try { return (fs.readFileSync(path.join(PROJECTS_DIR, slug, '.env'), 'utf8').match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1] ?? '').trim(); } catch { return ''; } };
  const name = readJson<{ name?: string }>(path.join(PROJECTS_DIR, slug, 'project.json'), {}).name || slug;
  return { slug, name, appName: env('APP_NAME') || name, appDescription: env('APP_DESCRIPTION') };
}

export const SERVICE_PORT = Number(process.env.AI_TERMINAL_PORT ?? 3002);
export const SUPERVISOR_PORT = Number(process.env.AI_SUPERVISOR_PORT ?? 3003);
export const QA_PORT = Number(process.env.DASHBOARD_PORT ?? 3001);
export const UI_PORT = Number(process.env.AI_UI_PORT ?? 5173);

export const SERVICE_FILE = path.join(RUNTIME_DIR, 'service.json');
export const SUPERVISOR_FILE = path.join(RUNTIME_DIR, 'supervisor.json');
const CONFIG_FILE = path.join(AI_DIR, 'config.json');

// Claude Code permission modes offered in the UI. "auto" = the CLI's own classifier approves safe actions and asks for risky
// ones; bypassPermissions (no checks at all) is deliberately not offered.
export const PERMISSION_MODES = ['default', 'acceptEdits', 'auto', 'plan'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export type WorkMode = 'qa' | 'dev';
// The coding agent behind a conversation: the Claude Code CLI or the OpenAI Codex CLI.
export const ENGINES = ['claude', 'codex'] as const;
export type Engine = (typeof ENGINES)[number];

/** Non-sensitive integration preferences. Credentials are never stored here: each CLI keeps its own login. */
export interface AiConfig {
  cliPath: string;            // empty = auto-detect
  defaultModel: string;       // a CLI alias such as "default", "sonnet"; empty = CLI default
  defaultEngine: Engine;      // engine of a new chat
  codexPath: string;          // Codex CLI executable; empty = auto-detect
  codexDefaultModel: string;  // Codex model id; empty = Codex's own default
  defaultMode: WorkMode;
  defaultPermissionMode: PermissionMode;
  autoRestart: boolean;       // let Claude restart a managed service when it is safe (no active run, no interruption of itself)
  workingDir: string;         // empty = repository root
  idleMinutes: number;        // an idle Claude process is closed after this; the next message resumes the session
  autoContinueOnLimit: boolean; // a chat stopped by the usage limit waits for the reset and continues by itself
}

const DEFAULTS: AiConfig = {
  cliPath: '', defaultModel: '', defaultEngine: 'claude', codexPath: '', codexDefaultModel: '', defaultMode: 'dev', defaultPermissionMode: 'default', autoRestart: true, workingDir: '', idleMinutes: 20, autoContinueOnLimit: true,
};

export function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

/** Write via a temp file so a crash mid-write never leaves a half-written JSON file. */
export function writeJson(file: string, value: unknown) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

export function getConfig(): AiConfig {
  return { ...DEFAULTS, ...readJson<Partial<AiConfig>>(CONFIG_FILE, {}) };
}

export function saveConfig(patch: Partial<AiConfig>): AiConfig {
  const cur = getConfig();
  const next: AiConfig = { ...cur };
  if (patch.cliPath !== undefined) next.cliPath = String(patch.cliPath).trim();
  if (patch.defaultModel !== undefined) next.defaultModel = String(patch.defaultModel).trim();
  if ((ENGINES as readonly string[]).includes(patch.defaultEngine as string)) next.defaultEngine = patch.defaultEngine!;
  if (patch.codexPath !== undefined) next.codexPath = String(patch.codexPath).trim();
  if (patch.codexDefaultModel !== undefined) next.codexDefaultModel = String(patch.codexDefaultModel).trim();
  if (patch.defaultMode === 'qa' || patch.defaultMode === 'dev') next.defaultMode = patch.defaultMode;
  if ((PERMISSION_MODES as readonly string[]).includes(patch.defaultPermissionMode as string)) next.defaultPermissionMode = patch.defaultPermissionMode!;
  if (patch.autoRestart !== undefined) next.autoRestart = !!patch.autoRestart;
  if (patch.autoContinueOnLimit !== undefined) next.autoContinueOnLimit = !!patch.autoContinueOnLimit;
  if (patch.workingDir !== undefined) {
    const wd = String(patch.workingDir).trim();
    if (wd && !fs.existsSync(wd)) throw new Error(`Working directory does not exist: ${wd}`);
    next.workingDir = wd;
  }
  if (patch.idleMinutes !== undefined) next.idleMinutes = Math.min(240, Math.max(1, Number(patch.idleMinutes) || DEFAULTS.idleMinutes));
  writeJson(CONFIG_FILE, next);
  return next;
}

export const workingDir = () => getConfig().workingDir || REPO_ROOT;

export const newToken = () => crypto.randomBytes(24).toString('hex');
export const newId = () => crypto.randomUUID();

/** Browser origins allowed to talk to the local services (the dashboard in dev and built mode). */
export function allowedOrigins(): Set<string> {
  const extra = (process.env.AI_TERMINAL_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const set = new Set<string>(extra);
  for (const port of [UI_PORT, QA_PORT]) for (const host of ['localhost', '127.0.0.1', '[::1]']) set.add(`http://${host}:${port}`);
  return set;
}

/** Host header check against DNS rebinding: only loopback names are accepted. */
export function hostAllowed(host: string | undefined, port: number) {
  if (!host) return false;
  return ['localhost', '127.0.0.1', '[::1]'].some((h) => host === `${h}:${port}`);
}
