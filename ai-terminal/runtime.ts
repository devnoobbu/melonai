import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, SUPERVISOR_FILE, QA_PORT, UI_PORT, SERVICE_PORT, getConfig, readJson, workingDir } from './config';

// ---- project context ----

export function gitInfo(dir = workingDir()) {
  const git = (...args: string[]) => {
    try {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 8000, windowsHide: true });
      return r.status === 0 ? r.stdout.trim() : null;
    } catch { return null; }
  };
  const top = git('rev-parse', '--show-toplevel');
  if (!top) return { isRepo: false as const, root: null, branch: null, changes: [] as { status: string; path: string }[] };
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  const changes = (git('status', '--porcelain') ?? '').split('\n').filter(Boolean).slice(0, 200)
    .map((l) => ({ status: l.slice(0, 2).trim(), path: l.slice(3) }));
  return { isRepo: true as const, root: top, branch, changes };
}

const SKIP = new Set(['node_modules', '.git', 'dist', 'test-results', 'playwright-report', '.auth']);
const SKIP_SCAN = new Set([...SKIP, 'data']);

/** Resolves a path inside the working directory; anything outside it is refused. */
export function insideRoot(rel: string) {
  const root = path.resolve(workingDir());
  const abs = path.resolve(root, rel || '.');
  if (abs !== root && !abs.startsWith(root + path.sep)) throw Object.assign(new Error('Path is outside the project'), { status: 400 });
  return abs;
}

export function listDir(rel: string) {
  const abs = insideRoot(rel);
  const entries = fs.readdirSync(abs, { withFileTypes: true })
    .filter((e) => !(e.isDirectory() && e.name === '.git'))
    .map((e) => ({ name: e.name, dir: e.isDirectory(), path: path.relative(workingDir(), path.join(abs, e.name)).split(path.sep).join('/'), heavy: e.isDirectory() && SKIP.has(e.name) }));
  return entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
}

let recentCache: { at: number; files: { path: string; mtime: string }[] } | null = null;
/** Most recently modified source files; one bounded scan, cached for 30 s. */
export function recentFiles(limit = 15) {
  if (recentCache && Date.now() - recentCache.at < 30_000) return recentCache.files.slice(0, limit);
  const root = workingDir();
  const found: { path: string; t: number }[] = [];
  let budget = 5000;
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || budget <= 0) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (budget-- <= 0) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_SCAN.has(e.name) && !e.name.startsWith('.')) walk(p, depth + 1); }
      else { try { found.push({ path: path.relative(root, p).split(path.sep).join('/'), t: fs.statSync(p).mtimeMs }); } catch { /* vanished */ } }
    }
  };
  walk(root, 0);
  const files = found.sort((a, b) => b.t - a.t).slice(0, 40).map((f) => ({ path: f.path, mtime: new Date(f.t).toISOString() }));
  recentCache = { at: Date.now(), files };
  return files.slice(0, limit);
}

export function projectInfo() {
  const root = workingDir();
  const g = gitInfo(root);
  return { name: path.basename(root), root, git: g };
}

// ---- running services ----

export async function qaHealth(): Promise<{ up: boolean; activeRunId: number | null }> {
  try {
    const r = await fetch(`http://127.0.0.1:${QA_PORT}/api/status`, { signal: AbortSignal.timeout(2500) });
    if (!r.ok) return { up: false, activeRunId: null };
    const j: any = await r.json();
    return { up: true, activeRunId: j.running?.runId ?? j.activeRunId ?? null }; // a run of any project
  } catch { return { up: false, activeRunId: null }; }
}

export async function uiUp(): Promise<boolean> {
  try { const r = await fetch(`http://localhost:${UI_PORT}/`, { signal: AbortSignal.timeout(2500) }); return r.status < 500; } catch { return false; }
}

interface SupervisorFile { pid: number; port: number; token: string; mode: string; managed: string[] }
export interface SupervisedService { name: string; label: string; status: string; pid: number | null; port: number; managed: boolean; lastExit: string | null }

function supervisorFile(): SupervisorFile | null {
  const f = readJson<SupervisorFile | null>(SUPERVISOR_FILE, null);
  return f?.token ? f : null;
}

export async function supervisorStatus(): Promise<{ running: boolean; mode: string | null; services: SupervisedService[] }> {
  const f = supervisorFile();
  if (!f) return { running: false, mode: null, services: [] };
  try {
    const r = await fetch(`http://127.0.0.1:${f.port}/status`, { headers: { 'x-supervisor-token': f.token }, signal: AbortSignal.timeout(2500) });
    if (!r.ok) return { running: false, mode: null, services: [] };
    const j: any = await r.json();
    return { running: true, mode: j.mode, services: j.services };
  } catch { return { running: false, mode: null, services: [] }; }
}

async function supervisorRestart(name: string): Promise<void> {
  const f = supervisorFile();
  if (!f) throw new Error('The supervisor is not running');
  const r = await fetch(`http://127.0.0.1:${f.port}/restart/${name}`, { method: 'POST', headers: { 'x-supervisor-token': f.token }, signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as any).error ?? `Supervisor answered ${r.status}`);
}

// ---- restart coordination ----

export type ServiceName = 'qa-backend' | 'dashboard-ui' | 'ai-terminal';
export const SERVICE_NAMES: ServiceName[] = ['qa-backend', 'dashboard-ui', 'ai-terminal'];
const SUP_NAME: Record<ServiceName, string> = { 'qa-backend': 'api', 'dashboard-ui': 'ui', 'ai-terminal': 'terminal' };
const LABEL: Record<ServiceName, string> = { 'qa-backend': 'QA dashboard API', 'dashboard-ui': 'Dashboard UI', 'ai-terminal': 'AI Terminal service' };

function scripts(): Record<string, string> {
  return readJson<{ scripts?: Record<string, string> }>(path.join(REPO_ROOT, 'package.json'), {}).scripts ?? {};
}

/** Manual steps built from the real package.json scripts. */
export async function manualSteps(service: ServiceName): Promise<{ steps: string[]; commands: string[] }> {
  const s = scripts();
  const devUi = await uiUp();
  if (service === 'ai-terminal') {
    const cmd = s['ai-terminal'] ? 'npm run ai-terminal' : 'npx tsx ai-terminal/service.ts';
    return {
      steps: ['Stop the running AI Terminal service (Ctrl+C in its terminal window).', `From the project folder (${REPO_ROOT}) run: ${cmd}`, 'Come back to the AI Terminal tab; it reconnects by itself and earlier conversations resume from their saved session.'],
      commands: [cmd],
    };
  }
  if (service === 'dashboard-ui') {
    const cmd = s.dashboard ? 'npm run dashboard' : 'npm --prefix dashboard run dev';
    return { steps: ['Stop the dashboard dev server (Ctrl+C in its terminal window).', `Run: ${cmd}`, 'Refresh the browser.'], commands: [cmd] };
  }
  const cmd = devUi && s.dashboard ? 'npm run dashboard' : s.server ? 'npm run server' : 'npx tsx server/index.ts';
  const steps = [
    `Stop the existing QA application (Ctrl+C in the terminal running "${devUi && s.dashboard ? 'npm run dashboard' : 'npm run server'}").`,
    `From the project folder (${REPO_ROOT}) run: ${cmd}`,
    'Refresh the browser.',
  ];
  if (s.platform) steps.push('Tip: start the QA app with "npm run platform" instead, and the AI Terminal can restart it for you next time.');
  return { steps, commands: [cmd] };
}

export interface RestartAssessment {
  service: ServiceName; label: string;
  decision: 'auto' | 'approval' | 'manual';
  reasons: string[];               // why approval / manual action is needed
  steps?: string[]; commands?: string[];
}

/** ctx.runningSessions: Claude sessions working right now, not counting the one that requested the restart. */
export async function assessRestart(service: ServiceName, ctx: { runningSessions: number; requestedBySession: boolean }): Promise<RestartAssessment> {
  const sup = await supervisorStatus();
  const svc = sup.services.find((x) => x.name === SUP_NAME[service]);
  const base = { service, label: LABEL[service] };
  if (!sup.running || !svc || !svc.managed) {
    const why = !sup.running
      ? 'The AI Terminal supervisor is not running, so no process here can restart it.'
      : !svc ? `The ${LABEL[service]} is not managed by the restart controller (started outside "npm run platform").`
        : `The ${LABEL[service]} was already running when the supervisor started, so it is not managed by the restart controller.`;
    return { ...base, decision: 'manual', reasons: [why], ...(await manualSteps(service)) };
  }
  const reasons: string[] = [];
  if (service === 'qa-backend') {
    const h = await qaHealth();
    if (h.activeRunId) reasons.push(`Automation run #${h.activeRunId} is in progress. Restarting the API stops it and marks it as an error.`);
  }
  if (service === 'ai-terminal') {
    // Ending the requesting conversation's own turn is part of its task (it continues by itself after the
    // restart), so it is no reason to ask. Interrupting anyone else's work is.
    // ctx.runningSessions excludes the requesting conversation.
    if (!ctx.requestedBySession) reasons.push('Restarting the AI Terminal service ends any Claude turn in progress.');
    else if (ctx.runningSessions > 0) reasons.push(`${ctx.runningSessions} other Claude session(s) are working right now and will be interrupted.`);
  }
  if (!getConfig().autoRestart) reasons.push('Automatic restarts are turned off in Settings.');
  return { ...base, decision: reasons.length ? 'approval' : 'auto', reasons };
}

/** Restarts a managed service through the supervisor and waits until it answers again. */
export async function performRestart(service: ServiceName): Promise<{ ok: boolean; message: string }> {
  await supervisorRestart(SUP_NAME[service]);
  if (service === 'ai-terminal') return { ok: true, message: 'Restart requested; the AI Terminal service is going down now.' };
  const deadline = Date.now() + 90_000;
  await new Promise((r) => setTimeout(r, 1500));
  while (Date.now() < deadline) {
    const sup = await supervisorStatus();
    const svc = sup.services.find((x) => x.name === SUP_NAME[service]);
    if (svc?.status === 'failed') return { ok: false, message: `${LABEL[service]} keeps exiting after the restart. Check data/ai-terminal/logs/${SUP_NAME[service]}.log.` };
    const up = service === 'qa-backend' ? (await qaHealth()).up : await uiUp();
    if (up && svc?.status === 'running') return { ok: true, message: `${LABEL[service]} restarted and is responding normally.` };
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { ok: false, message: `${LABEL[service]} did not answer within 90 seconds after the restart. Check data/ai-terminal/logs/${SUP_NAME[service]}.log.` };
}

// ---- runtime architecture, for Claude (system prompt + platform_status tool) and the UI ----

export async function runtimeSnapshot(extra: { activeSessions: number }) {
  const [sup, qa, ui] = await Promise.all([supervisorStatus(), qaHealth(), uiUp()]);
  const managed = (n: string) => sup.services.find((s) => s.name === n && s.managed);
  return {
    supervisor: sup.running ? { mode: sup.mode, services: sup.services } : null,
    services: [
      { name: 'qa-backend', label: LABEL['qa-backend'], port: QA_PORT, up: qa.up, managed: !!managed('api'), reload: 'No hot reload (tsx without watch): changes to server/*.ts need a restart.' },
      { name: 'dashboard-ui', label: LABEL['dashboard-ui'], port: UI_PORT, up: ui, managed: !!managed('ui'), reload: 'Vite hot module replacement: changes in dashboard/src apply by themselves; vite.config.ts changes make Vite restart itself.' },
      { name: 'ai-terminal', label: LABEL['ai-terminal'], port: SERVICE_PORT, up: true, managed: !!managed('terminal'), reload: 'Changes to ai-terminal/*.ts (except supervisor.ts) need a restart of this service, which ends running Claude turns.' },
    ],
    activeAutomationRunId: qa.activeRunId,
    activeClaudeSessions: extra.activeSessions,
    autoRestart: getConfig().autoRestart,
  };
}
