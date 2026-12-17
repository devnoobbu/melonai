/**
 * Process supervisor for the AI Terminal (and optionally the whole platform).
 *
 *   npm run ai-terminal   -> supervises the AI Terminal service only (run the QA dashboard as before)
 *   npm run platform      -> supervises the QA API, the dashboard UI (Vite) and the AI Terminal service
 *
 * It is deliberately small and is never restarted by Claude: it is the independent process that can restart the others,
 * including the AI Terminal service itself. Control endpoint: 127.0.0.1:AI_SUPERVISOR_PORT, token in data/ai-terminal/runtime.
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, ChildProcess } from 'node:child_process';
import { REPO_ROOT, LOG_DIR, SUPERVISOR_FILE, SUPERVISOR_PORT, SERVICE_PORT, QA_PORT, UI_PORT, newToken, readJson, writeJson } from './config';

const TSX_CLI = require.resolve('tsx/cli', { paths: [REPO_ROOT] });
const VITE_BIN = path.join(REPO_ROOT, 'dashboard', 'node_modules', 'vite', 'bin', 'vite.js');

type Status = 'starting' | 'running' | 'stopped' | 'crashed' | 'failed' | 'external' | 'restarting';
interface Spec { name: string; label: string; args: string[]; cwd: string; port: number; health: string }
interface Child { spec: Spec; status: Status; proc: ChildProcess | null; pid: number | null; startedAt: string | null; crashes: number[]; manualRestarts: number[]; lastExit: string | null; stopping: boolean }

const SPECS: Record<string, Spec> = {
  terminal: { name: 'terminal', label: 'AI Terminal service', args: [TSX_CLI, path.join('ai-terminal', 'service.ts')], cwd: REPO_ROOT, port: SERVICE_PORT, health: `http://127.0.0.1:${SERVICE_PORT}/health` },
  // AI_SUPERVISOR_API_ENTRY lets the tests supervise a stand-in API instead of the real one (which opens data/dashboard.db).
  api: { name: 'api', label: 'QA dashboard API', args: [TSX_CLI, process.env.AI_SUPERVISOR_API_ENTRY ?? path.join('server', 'index.ts')], cwd: REPO_ROOT, port: QA_PORT, health: `http://127.0.0.1:${QA_PORT}/api/status` },
  ui: { name: 'ui', label: 'Dashboard UI (Vite dev server)', args: [VITE_BIN], cwd: path.join(REPO_ROOT, 'dashboard'), port: UI_PORT, health: `http://localhost:${UI_PORT}/` },
};

const all = process.argv.includes('--all');
const names = process.env.AI_SUPERVISOR_SERVICES?.split(',').map((s) => s.trim()).filter((s) => s in SPECS) ?? (all ? ['api', 'ui', 'terminal'] : ['terminal']);
const children = new Map<string, Child>();
const token = newToken();

const MAX_CRASHES = 5, CRASH_WINDOW = 2 * 60_000;     // after 5 crashes in 2 minutes a service is left stopped (no restart loops)
const MAX_MANUAL = 4, MANUAL_WINDOW = 5 * 60_000;     // at most 4 requested restarts per service in 5 minutes

function log(name: string, text: string) {
  const file = path.join(LOG_DIR, `${name}.log`);
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > 5_000_000) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(-2_000_000));
    fs.appendFileSync(file, text);
  } catch { /* logging is best effort */ }
  for (const line of text.split(/\r?\n/)) if (line.trim()) process.stdout.write(`[${name}] ${line}\n`);
}

function portInUse(port: number): Promise<boolean> {
  const probe = (host: string) => new Promise<boolean>((resolve) => {
    const s = net.connect({ host, port });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    s.setTimeout(800, () => { s.destroy(); resolve(false); });
  });
  return Promise.all([probe('127.0.0.1'), probe('::1')]).then((r) => r.some(Boolean));
}

function killTree(pid: number) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } } }
}

async function start(c: Child): Promise<void> {
  if (c.proc) return;
  if (await portInUse(c.spec.port)) {
    c.status = 'external';
    log('supervisor', `${c.spec.label}: port ${c.spec.port} is already in use by another process; not managing it.\n`);
    return;
  }
  c.status = 'starting'; c.stopping = false;
  const proc = spawn(process.execPath, c.spec.args, {
    cwd: c.spec.cwd, windowsHide: true, detached: process.platform !== 'win32',
    env: { ...process.env, AI_SUPERVISED: '1', FORCE_COLOR: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  c.proc = proc; c.pid = proc.pid ?? null; c.startedAt = new Date().toISOString();
  log('supervisor', `started ${c.spec.label} (pid ${proc.pid})\n`);
  proc.stdout!.on('data', (d) => log(c.spec.name, String(d)));
  proc.stderr!.on('data', (d) => log(c.spec.name, String(d)));
  proc.on('error', (e) => log('supervisor', `${c.spec.label} failed to start: ${e.message}\n`));
  proc.on('exit', (code, signal) => {
    c.proc = null; c.pid = null;
    c.lastExit = `${new Date().toISOString()} code=${code} signal=${signal ?? ''}`;
    if (c.stopping) { c.status = 'stopped'; return; }
    const now = Date.now();
    c.crashes = c.crashes.filter((t) => now - t < CRASH_WINDOW).concat(now);
    if (c.crashes.length >= MAX_CRASHES) {
      c.status = 'failed';
      log('supervisor', `${c.spec.label} exited ${c.crashes.length} times in 2 minutes; leaving it stopped. Fix the error (see data/ai-terminal/logs/${c.spec.name}.log) and restart it.\n`);
      return;
    }
    c.status = 'crashed';
    const delay = 1000 * 2 ** (c.crashes.length - 1);
    log('supervisor', `${c.spec.label} exited unexpectedly (code ${code}); restarting in ${delay / 1000}s\n`);
    setTimeout(() => { if (c.status === 'crashed') start(c); }, delay);
  });
  // Promote to "running" once the health URL answers.
  for (let i = 0; i < 120 && c.proc === proc; i++) {
    try { const r = await fetch(c.spec.health, { signal: AbortSignal.timeout(1500) }); if (r.status < 500) { c.status = 'running'; return; } } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
}

function stop(c: Child): Promise<void> {
  return new Promise((resolve) => {
    if (!c.proc || !c.pid) { c.status = 'stopped'; return resolve(); }
    c.stopping = true;
    const proc = c.proc;
    proc.once('exit', () => resolve());
    killTree(c.pid);
    setTimeout(() => { if (c.proc === proc) { try { proc.kill('SIGKILL'); } catch { /* gone */ } } resolve(); }, 8000);
  });
}

async function restart(c: Child) {
  c.status = 'restarting';
  await stop(c);
  c.crashes = [];
  await start(c);
}

const snapshot = () => ({
  pid: process.pid, mode: all ? 'platform' : 'ai-terminal', startedAt: bootedAt,
  services: [...children.values()].map((c) => ({ name: c.spec.name, label: c.spec.label, status: c.status, pid: c.pid, port: c.spec.port, startedAt: c.startedAt, lastExit: c.lastExit, managed: c.status !== 'external' })),
});

const bootedAt = new Date().toISOString();

const server = http.createServer(async (req, res) => {
  const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  // Local programs only: no browser origin, a loopback Host header and the token from the runtime file.
  if (req.headers.origin) return send(403, { error: 'Browser requests are not accepted' });
  if (req.headers['x-supervisor-token'] !== token) return send(401, { error: 'Bad token' });
  const url = new URL(req.url ?? '/', 'http://x');
  if (req.method === 'GET' && url.pathname === '/status') return send(200, snapshot());
  const m = url.pathname.match(/^\/(restart|start)\/(\w+)$/);
  if (req.method === 'POST' && m) {
    const c = children.get(m[2]);
    if (!c) return send(404, { error: `Service "${m[2]}" is not managed by this supervisor` });
    if (c.status === 'external') return send(409, { error: `${c.spec.label} was started outside the supervisor; restart it where it was started.` });
    if (m[1] === 'restart') {
      const now = Date.now();
      c.manualRestarts = c.manualRestarts.filter((t) => now - t < MANUAL_WINDOW);
      if (c.manualRestarts.length >= MAX_MANUAL) return send(429, { error: `${c.spec.label} was restarted ${MAX_MANUAL} times in 5 minutes; refusing to restart it again automatically.` });
      c.manualRestarts.push(now);
      send(202, { accepted: true });
      setTimeout(() => restart(c), 300); // answer first: the caller may be the process being restarted
      return;
    }
    send(202, { accepted: true });
    if (!c.proc) start(c);
    return;
  }
  send(404, { error: 'Not found' });
});

async function main() {
  const prev = readJson<{ pid?: number; port?: number } | null>(SUPERVISOR_FILE, null);
  if (prev?.pid && prev.pid !== process.pid) {
    let alive = false;
    try { process.kill(prev.pid, 0); alive = true; } catch { /* not running */ }
    if (alive && await portInUse(prev.port ?? SUPERVISOR_PORT)) {
      console.log(`The AI Terminal supervisor is already running (pid ${prev.pid}). Stop it first.`);
      process.exit(0);
    }
  }
  server.listen(SUPERVISOR_PORT, '127.0.0.1', () => {
    writeJson(SUPERVISOR_FILE, { pid: process.pid, port: SUPERVISOR_PORT, token, mode: all ? 'platform' : 'ai-terminal', managed: names, startedAt: bootedAt });
    log('supervisor', `supervisor on 127.0.0.1:${SUPERVISOR_PORT} (${all ? 'QA API + UI + AI Terminal' : 'AI Terminal only'})\n`);
  });
  server.on('error', (e) => { console.error(`Supervisor cannot listen on ${SUPERVISOR_PORT}: ${e.message}`); process.exit(1); });
  for (const n of names) {
    const c: Child = { spec: SPECS[n], status: 'stopped', proc: null, pid: null, startedAt: null, crashes: [], manualRestarts: [], lastExit: null, stopping: false };
    children.set(n, c);
  }
  await Promise.all([...children.values()].map(start));
  if (all) {
    const ui = children.get('ui');
    if (ui?.status === 'running') log('supervisor', `Dashboard: http://localhost:${UI_PORT}  (AI Terminal tab)\n`);
  }
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log('supervisor', 'stopping services…\n');
  await Promise.all([...children.values()].map(stop));
  try { if (readJson<{ pid?: number }>(SUPERVISOR_FILE, {}).pid === process.pid) fs.unlinkSync(SUPERVISOR_FILE); } catch { /* gone */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);

main();
