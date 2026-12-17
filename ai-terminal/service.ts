/**
 * AI Terminal service: a local process, separate from the QA API, that runs Claude Code sessions and streams them to the
 * dashboard. Binds to 127.0.0.1 only; browser calls need an allowed Origin and the per-boot token from /handshake.
 * Start it with "npm run ai-terminal" (supervised) — see README.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, ChildProcess } from 'node:child_process';
import {
  SERVICE_PORT, SERVICE_FILE, RUNTIME_DIR, PERMISSION_MODES, PermissionMode, WorkMode, ENGINES, Engine, allowedOrigins, hostAllowed, getConfig, saveConfig,
  newId, newToken, readJson, writeJson, workingDir, isProject } from './config';
import { cliStatus, invalidateStatus, discoverModels, installPlan, updatePlan, loginPlan, logoutPlan, latestVersion, compareVersions, spawnCli } from './cli';
import {
  codexStatus, invalidateCodexStatus, discoverCodexModels, codexInstallPlan, codexUpdatePlan, codexLoginPlan, latestCodexVersion, spawnCodex, spawnNpm,
} from './codex-cli';
import * as store from './store';
import { SessionManager } from './session';
import { NoticeAction, redact } from './store';
import {
  projectInfo, recentFiles, listDir, insideRoot, runtimeSnapshot, assessRestart, performRestart, supervisorStatus, qaHealth,
  ServiceName, SERVICE_NAMES,
} from './runtime';
import * as context from './context-docs';
import * as attachments from './attachments';
import * as localFiles from './local-files';
import { startAutoReviewWatcher } from './auto-fix';

const BOOT_ID = newId();
const TOKEN = newToken();
const BASE_URL = `http://127.0.0.1:${SERVICE_PORT}`;
const RESTART_MARKER = path.join(RUNTIME_DIR, 'restart-marker.json');

// ---- event bus (SSE with replay so a reloaded or reconnecting browser misses nothing) ----

interface Ev { seq: number; type: string; [k: string]: unknown }
const events: Ev[] = [];
let seq = 0;
const clients = new Set<http.ServerResponse>();
const MAX_EVENTS = 3000;

function emit(type: string, payload: Record<string, unknown> = {}) {
  const ev: Ev = { seq: ++seq, type, ...payload };
  events.push(ev);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  const data = `id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`;
  for (const c of clients) c.write(data);
}

// ---- subscription usage: the latest rate-limit info from any session, kept across restarts ----

const USAGE_FILE = path.join(RUNTIME_DIR, 'usage.json');
interface UsageWindow { utilization: number; resetsAt: number }
interface Usage { at: string; status: string | null; rateLimitType: string | null; resetsAt: number | null; windows: Record<string, UsageWindow> }
let usage: Usage | null = readJson<Usage | null>(USAGE_FILE, null);

function recordUsage(info: any) {
  if (!info || typeof info !== 'object') return;
  // Windows missing from one event keep their last value (each event may carry only the windows that moved).
  const windows = { ...(usage?.windows ?? {}) };
  for (const [k, w] of Object.entries<any>(info.unifiedWindows ?? {})) {
    if (w && typeof w.utilization === 'number') windows[k] = { utilization: w.utilization, resetsAt: Number(w.resetsAt) || 0 };
  }
  if (typeof info.utilization === 'number' && info.rateLimitType && !info.unifiedWindows?.[info.rateLimitType]) {
    windows[info.rateLimitType] = { utilization: info.utilization, resetsAt: Number(info.resetsAt) || 0 };
  }
  usage = { at: new Date().toISOString(), status: info.status ?? null, rateLimitType: info.rateLimitType ?? null, resetsAt: Number(info.resetsAt) || null, windows };
  try { writeJson(USAGE_FILE, usage); } catch { /* best effort */ }
  emit('usage', { usage });
}

// ---- Codex usage: the latest rate-limit windows from any Codex session (usedPercent 0-100, resetsAt unix seconds) ----

const CODEX_USAGE_FILE = path.join(RUNTIME_DIR, 'codex-usage.json');
interface CodexUsage { at: string; planType: string | null; windows: Record<string, { usedPercent: number; windowMins: number | null; resetsAt: number }> }
let codexUsage: CodexUsage | null = readJson<CodexUsage | null>(CODEX_USAGE_FILE, null);

function recordCodexUsage(info: any) {
  if (!info || typeof info !== 'object') return;
  const windows = { ...(codexUsage?.windows ?? {}) };
  for (const k of ['primary', 'secondary']) {
    const w = info[k];
    if (w && typeof w.usedPercent === 'number') windows[k] = { usedPercent: w.usedPercent, windowMins: Number(w.windowDurationMins) || null, resetsAt: Number(w.resetsAt) || 0 };
  }
  if (!Object.keys(windows).length) return;
  codexUsage = { at: new Date().toISOString(), planType: info.planType ?? codexUsage?.planType ?? null, windows };
  try { writeJson(CODEX_USAGE_FILE, codexUsage); } catch { /* best effort */ }
  emit('usage.codex', { usage: codexUsage });
}

const sessions = new SessionManager((type, payload = {}) => {
  emit(type, payload);
  // Each engine has its own usage card in the project panel.
  if (type === 'conv.ratelimit') { if (payload.engine === 'codex') recordCodexUsage(payload.info); else recordUsage(payload.info); }
}, { url: BASE_URL, token: TOKEN });

// ---- global notifications (not tied to a conversation) ----

interface Notification { id: string; at: string; level: string; title: string; body: string; steps?: string[]; commands?: string[]; actions?: NoticeAction[]; resolved: string | null }
const notifications: Notification[] = [];
function notify(n: Omit<Notification, 'id' | 'at' | 'resolved'>) {
  const full: Notification = { id: newId(), at: new Date().toISOString(), resolved: null, ...n, body: redact(n.body) };
  notifications.push(full);
  if (notifications.length > 50) notifications.shift();
  emit('notification', { notification: full });
  return full;
}

// ---- auto-review of failed runs (Settings → Automation in the dashboard; see auto-fix.ts) ----

startAutoReviewWatcher(sessions, emit, notify);

// ---- operations: install / update / login / restarts ----

interface Op { id: string; kind: string; title: string; status: 'running' | 'done' | 'failed' | 'cancelled'; startedAt: string; finishedAt: string | null; output: string; exitCode: number | null; proc?: ChildProcess | null; needsInput?: boolean }
const ops = new Map<string, Op>();
const opView = (o: Op) => ({ id: o.id, kind: o.kind, title: o.title, status: o.status, startedAt: o.startedAt, finishedAt: o.finishedAt, output: o.output, exitCode: o.exitCode, needsInput: !!o.needsInput });

function startOp(kind: string, title: string, make: () => ChildProcess, after?: (ok: boolean) => void): Op {
  if ([...ops.values()].some((o) => o.status === 'running' && ['install', 'update', 'login', 'logout', 'codex-install', 'codex-update', 'codex-login'].includes(o.kind))) throw Object.assign(new Error('Another setup operation is still running'), { status: 409 });
  const op: Op = { id: newId(), kind, title, status: 'running', startedAt: new Date().toISOString(), finishedAt: null, output: '', exitCode: null, needsInput: kind === 'login' || kind === 'codex-login' };
  ops.set(op.id, op);
  const out = (d: unknown) => {
    const text = redact(String(d).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, ''));
    op.output = (op.output + text).slice(-30000);
    emit('op.output', { opId: op.id, text });
  };
  try {
    op.proc = make();
  } catch (e) {
    op.status = 'failed'; op.finishedAt = new Date().toISOString(); op.output = (e as Error).message;
    emit('op.update', { op: opView(op) });
    return op;
  }
  op.proc.stdout?.on('data', out);
  op.proc.stderr?.on('data', out);
  op.proc.on('error', (e) => out(`\n${e.message}\n`));
  op.proc.on('close', (code) => {
    if (op.status === 'running') op.status = code === 0 ? 'done' : 'failed';
    op.exitCode = code; op.finishedAt = new Date().toISOString(); op.proc = null; op.needsInput = false;
    invalidateStatus(); invalidateCodexStatus();
    emit('op.update', { op: opView(op) });
    after?.(op.status === 'done');
  });
  emit('op.update', { op: opView(op) });
  return op;
}

// ---- restart coordination ----

async function requestRestart(service: ServiceName, reason: string, convId: string | null) {
  const conv = convId ? store.get(convId) : undefined;
  const session = conv ? sessions.get(conv) : null;
  const a = await assessRestart(service, { runningSessions: sessions.active().filter((s) => s !== session).length, requestedBySession: !!session });
  const post = (level: any, title: string, body: string, extra: { steps?: string[]; commands?: string[]; actions?: NoticeAction[] } = {}) =>
    session ? session.notice(level, title, body, extra) : notify({ level, title, body, ...extra });

  if (a.decision === 'manual') {
    post('manual', 'User Action Required', `The changes have been saved, but the ${a.label} must be restarted manually.\n\nReason: ${a.reasons.join(' ')}${reason ? `\n\nWhy a restart is needed: ${reason}` : ''}`, { steps: a.steps, commands: a.commands });
    return { outcome: 'manual', message: `Restart not possible from here. ${a.reasons.join(' ')} The user was shown these steps: ${(a.steps ?? []).join(' / ')}. Do not try to restart it with shell commands.` };
  }
  if (a.decision === 'approval') {
    post('approval', 'Restart Required', `The ${a.label} must restart to apply the changes.${reason ? `\n\n${reason}` : ''}\n\n${a.reasons.join('\n')}`, {
      actions: [
        { label: 'Restart Now', action: 'restart', args: { service }, kind: 'primary' },
        { label: 'Restart Later', action: 'later' },
        { label: 'Cancel', action: 'cancel' },
      ],
    });
    return { outcome: 'approval-requested', message: `The user was asked to approve restarting the ${a.label} (${a.reasons.join(' ')}). Do not retry; tell the user the restart is waiting for their approval and finish your summary.` };
  }
  return doRestart(service, a.label, session ? (l, t, b) => session.notice(l, t, b) : (l, t, b) => notify({ level: l, title: t, body: b }),
    session ? { convId: session.conv.id, viewer: session.viewer, reason } : undefined);
}

/** resume: the conversation that asked for its own service restart; it continues by itself afterwards. */
async function doRestart(service: ServiceName, label: string, post: (level: any, title: string, body: string) => unknown,
  resume?: { convId: string; viewer?: string; reason: string }) {
  emit('op.update', { op: { id: `restart-${service}`, kind: 'restart', title: `Restarting ${label}`, status: 'running', startedAt: new Date().toISOString(), finishedAt: null, output: '', exitCode: null } });
  try {
    if (service === 'ai-terminal') {
      store.flushAll();
      writeJson(RESTART_MARKER, { at: new Date().toISOString(), conversations: sessions.active().map((s) => s.conv.id), resume: resume ?? null });
    }
    const r = await performRestart(service);
    emit('op.update', { op: { id: `restart-${service}`, kind: 'restart', title: `Restarting ${label}`, status: r.ok ? 'done' : 'failed', startedAt: '', finishedAt: new Date().toISOString(), output: r.message, exitCode: null } });
    if (service !== 'ai-terminal') post(r.ok ? 'success' : 'error', r.ok ? `${label} Restart Completed` : `${label} Restart Failed`, r.ok ? `${r.message}` : `${r.message}\n\nThe code changes are saved; nothing was reverted.`);
    return { outcome: r.ok ? 'restarted' : 'failed', message: r.message };
  } catch (e) {
    const msg = (e as Error).message;
    post('error', `${label} Restart Failed`, `${msg}\n\nThe code changes are saved; nothing was reverted.`);
    emit('op.update', { op: { id: `restart-${service}`, kind: 'restart', title: `Restarting ${label}`, status: 'failed', startedAt: '', finishedAt: new Date().toISOString(), output: msg, exitCode: null } });
    return { outcome: 'failed', message: msg };
  }
}

/** Approve / postpone / cancel a notice's action (restart approval cards, retries, dismissals). */
async function noticeAction(convId: string | null, noticeId: string, action: string, args: Record<string, unknown> = {}) {
  const conv = convId ? store.get(convId) : undefined;
  const session = conv ? sessions.get(conv) : null;
  const resolve = (text: string) => {
    if (conv) {
      const it = store.findItem(conv, noticeId);
      if (it?.kind === 'notice') { it.resolved = text; store.save(conv); emit('item.update', { convId: conv.id, itemId: noticeId, patch: { resolved: text } }); }
    } else {
      const n = notifications.find((x) => x.id === noticeId);
      if (n) { n.resolved = text; emit('notification', { notification: n }); }
    }
  };
  switch (action) {
    case 'dismiss': resolve('Dismissed'); return { ok: true };
    case 'cancel': resolve('Restart cancelled'); return { ok: true };
    case 'later': resolve('Postponed — restart from the Project panel when ready'); return { ok: true };
    case 'retry': if (!session) throw new Error('No conversation'); resolve('Retried'); session.retry(); return { ok: true };
    case 'continue-now': session?.continueNow?.(); return { ok: true };
    case 'cancel-continue': session?.cancelContinue?.(); return { ok: true };
    case 'restart': {
      const service = String(args.service) as ServiceName;
      if (!SERVICE_NAMES.includes(service)) throw Object.assign(new Error('Unknown service'), { status: 400 });
      const a = await assessRestart(service, { runningSessions: sessions.active().length, requestedBySession: false });
      if (a.decision === 'manual') { resolve('Cannot restart automatically'); return requestRestart(service, '', convId); }
      resolve(service === 'ai-terminal' ? 'Approved — restarting the AI Terminal service' : 'Approved — restarting');
      const post = session ? (l: any, t: string, b: string) => session.notice(l, t, b) : (l: any, t: string, b: string) => notify({ level: l, title: t, body: b });
      return doRestart(service, a.label, post, session ? { convId: session.conv.id, viewer: session.viewer, reason: 'restart approved by the user' } : undefined);
    }
    default: throw Object.assign(new Error(`Unknown action ${action}`), { status: 400 });
  }
}

// ---- HTTP ----

type Handler = (req: http.IncomingMessage, url: URL, body: any, params: string[]) => unknown | Promise<unknown>;
const routes: { method: string; re: RegExp; fn: Handler; internal?: boolean }[] = [];
const route = (method: string, pattern: string, fn: Handler, internal = false) =>
  routes.push({ method, re: new RegExp('^' + pattern.replace(/:\w+/g, '([^/]+)') + '$'), fn, internal });

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const conversation = (id: string) => store.get(id) ?? (() => { throw fail(404, 'Conversation not found'); })();
// The Melon QA project a request is about: header x-melon-project, or ?project= (uploads, raw files). '' = none.
const projectOf = (req: http.IncomingMessage, url: URL): string => {
  const slug = String(req.headers['x-melon-project'] ?? url.searchParams.get('project') ?? '');
  if (slug && !isProject(slug)) throw fail(404, `Project "${slug}" not found`);
  return slug;
};

route('GET', '/state', (r, u) => ({
  bootId: BOOT_ID, seq, pid: process.pid, supervised: process.env.AI_SUPERVISED === '1',
  conversations: store.list(projectOf(r, u)),
  sessions: Object.fromEntries([...sessions.sessions.values()].map((s) => [s.conv.id, { status: s.status, pid: s.pid, rateLimit: s.rateLimit, tasks: s.tasks }])),
  ops: [...ops.values()].map(opView).slice(-10),
  notifications: notifications.filter((n) => !n.resolved),
  config: getConfig(),
  usage,
  codexUsage,
}));

route('GET', '/config', () => getConfig());
route('PUT', '/config', (_r, _u, b) => saveConfig(b ?? {}));

route('GET', '/setup/status', async (_r, url) => {
  const [cli, sup] = await Promise.all([cliStatus(url.searchParams.has('force')), supervisorStatus()]);
  return { cli, service: { running: true, pid: process.pid, port: SERVICE_PORT, supervised: process.env.AI_SUPERVISED === '1', bootId: BOOT_ID }, supervisor: sup, config: getConfig() };
});
route('GET', '/setup/latest', async () => {
  const [cli, latest] = await Promise.all([cliStatus(), latestVersion()]);
  return { installed: cli.version, latest, updateAvailable: !!(cli.version && latest && compareVersions(latest, cli.version) > 0), checkedAt: new Date().toISOString() };
});
route('GET', '/setup/plans', () => {
  const i = installPlan();
  return { install: { title: i.title, description: i.description, display: i.display, manual: i.manual }, update: updatePlan(), login: loginPlan(), logout: logoutPlan(), platform: process.platform };
});
route('POST', '/setup/install', (_r, _u, b) => {
  if (b?.confirm !== true) throw fail(400, 'Installation needs explicit confirmation');
  const plan = installPlan();
  return opView(startOp('install', plan.title, () => spawn(plan.command, plan.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }), (ok) => {
    notify(ok ? { level: 'success', title: 'Claude Code installed', body: 'The installer finished. If the status still says "not installed", restart the AI Terminal service so it picks up the new PATH, or set the executable path in Settings.' }
      : { level: 'error', title: 'Claude Code installation failed', body: 'See the installer output in Settings. You can install it by hand instead:', steps: plan.manual, commands: [plan.display] });
  }));
});
route('POST', '/setup/update', (_r, _u, b) => {
  if (b?.confirm !== true) throw fail(400, 'Updating needs explicit confirmation');
  if (sessions.running().some((s) => s.conv.engine !== 'codex')) throw fail(409, 'Close or wait for the running Claude sessions before updating Claude Code.');
  return opView(startOp('update', 'Update Claude Code', () => spawnCli(['update'], { stdio: ['ignore', 'pipe', 'pipe'] })));
});
route('POST', '/setup/login', () => opView(startOp('login', 'Log in to Claude Code', () => spawnCli(['auth', 'login'], { stdio: ['pipe', 'pipe', 'pipe'] }))));
route('POST', '/setup/logout', (_r, _u, b) => {
  if (b?.confirm !== true) throw fail(400, 'Logging out needs explicit confirmation');
  const claude = sessions.running().filter((s) => s.conv.engine !== 'codex');
  if (claude.some((s) => s.status !== 'idle')) throw fail(409, 'Wait for the working Claude sessions to finish (or stop them) before logging out.');
  // Idle Claude processes still hold the old login; close them (the next message resumes the conversation with the new one).
  for (const s of claude) s.close();
  return opView(startOp('logout', 'Log out of Claude Code', () => spawnCli(['auth', 'logout'], { stdio: ['ignore', 'pipe', 'pipe'] })));
});
route('POST', '/ops/:id/input', (_r, _u, b, [id]) => {
  const op = ops.get(id);
  if (!op?.proc?.stdin || op.status !== 'running') throw fail(409, 'This operation is not waiting for input');
  op.proc.stdin.write(String(b?.text ?? '').trim() + '\n');
  return { ok: true };
});
route('POST', '/ops/:id/cancel', (_r, _u, _b, [id]) => {
  const op = ops.get(id);
  if (!op?.proc) throw fail(409, 'Not running');
  op.status = 'cancelled'; op.proc.kill();
  return { ok: true };
});

// ---- Codex CLI: the same setup flow as Claude Code (status, install, update, login), with its official commands ----
route('GET', '/setup/codex/status', async (_r, url) => ({ cli: await codexStatus(url.searchParams.has('force')), config: getConfig() }));
route('GET', '/setup/codex/latest', async () => {
  const [cli, latest] = await Promise.all([codexStatus(), latestCodexVersion()]);
  return { installed: cli.version, latest, updateAvailable: !!(cli.version && latest && compareVersions(latest, cli.version) > 0), checkedAt: new Date().toISOString() };
});
route('GET', '/setup/codex/plans', () => {
  const i = codexInstallPlan(), u = codexUpdatePlan();
  return { install: { title: i.title, description: i.description, display: i.display, manual: i.manual }, update: { title: u.title, description: u.description, display: u.display, manual: u.manual }, login: codexLoginPlan(), platform: process.platform };
});
route('POST', '/setup/codex/install', (_r, _u, b) => {
  if (b?.confirm !== true) throw fail(400, 'Installation needs explicit confirmation');
  const plan = codexInstallPlan();
  return opView(startOp('codex-install', plan.title, () => spawnNpm(plan), (ok) => {
    notify(ok ? { level: 'success', title: 'Codex CLI installed', body: 'The installer finished. If the status still says "not installed", restart the AI Terminal service so it picks up the new PATH, or set the executable path in Settings.' }
      : { level: 'error', title: 'Codex CLI installation failed', body: 'See the installer output in Settings. You can install it by hand instead:', steps: plan.manual, commands: [plan.display] });
  }));
});
route('POST', '/setup/codex/update', (_r, _u, b) => {
  if (b?.confirm !== true) throw fail(400, 'Updating needs explicit confirmation');
  if (sessions.running().some((s) => s.conv.engine === 'codex')) throw fail(409, 'Close or wait for the running Codex sessions before updating Codex.');
  const plan = codexUpdatePlan();
  return opView(startOp('codex-update', plan.title, () => spawnNpm(plan)));
});
route('POST', '/setup/codex/login', () => opView(startOp('codex-login', 'Log in to Codex', () => spawnCodex(['login'], { stdio: ['pipe', 'pipe', 'pipe'] }))));

route('GET', '/models', async (_r, url) => ({ models: url.searchParams.get('engine') === 'codex' ? await discoverCodexModels(url.searchParams.has('force')) : await discoverModels(url.searchParams.has('force')) }));

const engineOf = (v: unknown): Engine => ((ENGINES as readonly string[]).includes(v as string) ? (v as Engine) : getConfig().defaultEngine);
const defaultModelOf = (engine: Engine) => (engine === 'codex' ? getConfig().codexDefaultModel : getConfig().defaultModel);

route('GET', '/conversations', (r, u) => store.list(projectOf(r, u)));
route('POST', '/conversations', (r, u, b) => {
  const cfg = getConfig();
  const engine = engineOf(b?.engine);
  const c = store.create({ engine, model: String(b?.model ?? defaultModelOf(engine)), mode: b?.mode === 'qa' ? 'qa' : b?.mode === 'dev' ? 'dev' : cfg.defaultMode, permissionMode: ((PERMISSION_MODES as readonly string[]).includes(b?.permissionMode) ? b.permissionMode : cfg.defaultPermissionMode) as PermissionMode, project: projectOf(r, u) });
  emit('conv.updated', { conv: store.meta(c) });
  return { ...c, session: { status: 'idle', pid: null, rateLimit: null, tasks: [] } };
});
route('GET', '/conversations/:id', (_r, url, _b, [id]) => {
  const c = conversation(id);
  const s = sessions.peek(id);
  // ?limit=N: only the newest N items (or the N before ?before=<item id>), so a long chat opens fast and the browser
  // fetches older items in pages. Without limit: everything, as before. olderCount = items not sent before the page.
  const limit = Math.max(0, Math.floor(Number(url.searchParams.get('limit')) || 0));
  const before = url.searchParams.get('before');
  const page = store.page(c, limit, before);
  return { ...c, items: page.items, olderCount: page.olderCount, session: { status: s?.status ?? 'idle', pid: s?.pid ?? null, rateLimit: s?.rateLimit ?? null, tasks: s?.tasks ?? [] } };
});
route('PATCH', '/conversations/:id', async (_r, _u, b, [id]) => {
  const c = conversation(id);
  const s = sessions.get(c);
  if (typeof b?.title === 'string' && b.title.trim()) { c.title = b.title.trim().slice(0, 120); store.save(c); }
  // The engine can only change before the first message (a session belongs to one CLI).
  if ((ENGINES as readonly string[]).includes(b?.engine) && b.engine !== c.engine) {
    if (c.items.length || c.sessionId || s.proc) throw fail(409, 'This chat already talks to one CLI. Start a new chat to use the other one.');
    sessions.drop(c.id);
    c.engine = b.engine; c.model = typeof b?.model === 'string' ? b.model : defaultModelOf(c.engine); c.resolvedModel = null; store.save(c);
    emit('conv.updated', { conv: store.meta(c) });
    return store.meta(c);
  }
  if (b?.mode === 'qa' || b?.mode === 'dev') {
    if (b.mode !== c.mode) {
      c.mode = b.mode as WorkMode; store.save(c);
      // The mode's guidance is part of the system prompt, which is set when the CLI starts: restart it at the next message.
      if (s.proc && s.status === 'idle') s.close();
    }
  }
  if (typeof b?.model === 'string' && b.model !== c.model) await s.setModel(b.model);
  if ((PERMISSION_MODES as readonly string[]).includes(b?.permissionMode) && b.permissionMode !== c.permissionMode) await s.setPermissionMode(b.permissionMode);
  emit('conv.updated', { conv: store.meta(c) });
  return store.meta(c);
});
route('DELETE', '/conversations/:id', (_r, _u, _b, [id]) => {
  conversation(id);
  sessions.drop(id);
  store.remove(id);
  try { fs.unlinkSync(path.join(RUNTIME_DIR, `mcp-${id}.json`)); } catch { /* none */ }
  emit('conv.deleted', { convId: id });
  return { ok: true };
});
const chatConversation = (id: string) => {
  const c = conversation(id);
  if (c.auto) throw fail(409, 'This is an automatic run: it is read-only. Start a new chat to ask Claude about it.');
  return c;
};
route('POST', '/conversations/:id/messages', (_r, _u, b, [id]) => {
  const images = attachments.resolve(b?.attachments);
  // An image alone is a valid message: it still needs a line of text for the CLI and the chat title.
  const text = String(b?.text ?? '').trim() || (images.length ? `(${images.length === 1 ? 'image' : `${images.length} images`} attached)` : '');
  if (!text) throw fail(400, 'Message is empty');
  sessions.get(chatConversation(id)).send(text, typeof b?.viewer === 'string' ? b.viewer : undefined, images);
  return { ok: true };
});
route('POST', '/conversations/:id/stop', (_r, _u, _b, [id]) => sessions.get(conversation(id)).interrupt());
route('POST', '/conversations/:id/tasks/:task/stop', (_r, _u, _b, [id, task]) => sessions.get(conversation(id)).stopTask(decodeURIComponent(task)));
route('POST', '/conversations/:id/retry', (_r, _u, _b, [id]) => { sessions.get(chatConversation(id)).retry(); return { ok: true }; });

// Automatic runs (e.g. Export results -> RTM wording): the dashboard sends one prompt; Claude answers without tools, and
// the conversation is kept in the history (own icon, read-only). The dashboard polls for the answer, then posts a closing note.
const autoConversation = (id: string) => {
  const c = conversation(id);
  if (!c.auto) throw fail(400, 'Not an automatic run');
  return c;
};
route('POST', '/auto-runs', (r, u, b) => {
  const str = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
  const prompt = str(b?.prompt, 400_000), system = str(b?.system, 20_000);
  if (!prompt || !system) throw fail(400, 'prompt and system are required');
  const cfg = getConfig();
  const engine: Engine = b?.engine === 'codex' ? 'codex' : 'claude';
  const c = store.create({
    engine, model: str(b?.model, 100) || defaultModelOf(engine), mode: cfg.defaultMode, permissionMode: 'plan', title: str(b?.title, 120) || 'Automatic run',
    auto: { kind: str(b?.kind, 40) || 'auto', label: str(b?.label, 60) || 'Auto', system }, project: projectOf(r, u),
  });
  emit('conv.updated', { conv: store.meta(c) });
  sessions.get(c).send(prompt);
  return { id: c.id };
});
route('GET', '/auto-runs/:id', (_r, _u, _b, [id]) => {
  const c = autoConversation(id);
  const status = sessions.peek(id)?.status ?? 'idle';
  const last = <K extends store.Item['kind']>(kind: K) => [...c.items].reverse().find((i) => i.kind === kind) as Extract<store.Item, { kind: K }> | undefined;
  const result = last('result');
  const failed = c.items.some((i) => i.kind === 'notice' && i.level === 'error');
  const done = status === 'idle' && (!!result || failed);
  return { status, done, ok: done && !!result?.ok, text: last('assistant')?.text ?? '', error: result && !result.ok ? result.text ?? 'Claude Code reported an error' : failed ? 'Claude Code stopped before it answered' : null };
});
route('POST', '/auto-runs/:id/note', (_r, _u, b, [id]) => {
  const c = autoConversation(id);
  const level = ['info', 'success', 'warning', 'error'].includes(b?.level) ? b.level : 'info';
  sessions.get(c).notice(level, String(b?.title ?? 'Result').slice(0, 200), String(b?.body ?? '').slice(0, 4000));
  return { ok: true };
});
route('POST', '/conversations/:id/permissions/:req', (_r, _u, b, [id, req]) => {
  const d = b?.decision;
  if (!['allow', 'allowAlways', 'deny'].includes(d)) throw fail(400, 'decision must be allow, allowAlways or deny');
  sessions.get(conversation(id)).decide(decodeURIComponent(req), d, { message: b?.message, answers: b?.answers });
  return { ok: true };
});
route('POST', '/conversations/:id/notices/:item', (_r, _u, b, [id, item]) => noticeAction(id, item, String(b?.action), b?.args ?? {}));
route('POST', '/notifications/:id', (_r, _u, b, [id]) => noticeAction(null, id, String(b?.action), b?.args ?? {}));
route('GET', '/conversations/:id/raw', (_r, _u, _b, [id]) => ({ lines: sessions.peek(id)?.rawLog ?? [], sessionId: store.get(id)?.sessionId ?? null }));

route('GET', '/project', () => ({ ...projectInfo(), recent: recentFiles() }));
route('GET', '/files', (_r, url) => listDir(url.searchParams.get('path') ?? ''));
route('GET', '/file', (_r, url) => {
  const abs = insideRoot(url.searchParams.get('path') ?? '');
  const st = fs.statSync(abs);
  if (!st.isFile()) throw fail(400, 'Not a file');
  if (st.size > 300_000) return { path: url.searchParams.get('path'), size: st.size, content: null, note: 'File is too large to preview' };
  const buf = fs.readFileSync(abs);
  if (buf.includes(0)) return { path: url.searchParams.get('path'), size: st.size, content: null, note: 'Binary file' };
  const isSecretFile = /(^|[\\/])\.env(\.|$)|credentials|\.pem$|\.key$/i.test(abs);
  return { path: url.searchParams.get('path'), size: st.size, content: isSecretFile ? redact(buf.toString('utf8')) : buf.toString('utf8'), mtime: st.mtime.toISOString() };
});
route('GET', '/context/docs', (r, u) => ({ docs: context.listDocs(projectOf(r, u)), allowed: context.ALLOWED_EXT, maxBytes: context.MAX_DOC_BYTES }));
route('PATCH', '/context/docs/:id', (r, u, b, [id]) => context.updateDoc(projectOf(r, u), id, { description: b?.description }));
route('DELETE', '/context/docs/:id', (r, u, _b, [id]) => context.removeDoc(projectOf(r, u), id));
route('GET', '/context/docs/:id/text', (r, u, _b, [id]) => {
  const d = context.getDoc(projectOf(r, u), id);
  const src = d.text ?? (['md', 'txt', 'csv', 'json'].includes(d.ext) ? d.file : null);
  if (!src) return { content: null, note: d.textError ?? null };
  const buf = fs.readFileSync(context.absPath(src));
  return { content: buf.subarray(0, 300_000).toString('utf8'), truncated: buf.length > 300_000 };
});
route('GET', '/runtime', () => runtimeSnapshot({ activeSessions: sessions.active().length }));
route('POST', '/restart', async (_r, _u, b) => {
  const service = String(b?.service) as ServiceName;
  if (!SERVICE_NAMES.includes(service)) throw fail(400, 'Unknown service');
  // A restart pressed in the UI is the user's own decision; it still refuses unmanaged services and reports interruptions.
  const a = await assessRestart(service, { runningSessions: sessions.active().length, requestedBySession: false });
  if (a.decision === 'manual') return requestRestart(service, '', null);
  if (a.decision === 'approval' && b?.confirm !== true) return { outcome: 'confirm', message: a.reasons.join('\n'), reasons: a.reasons };
  return doRestart(service, a.label, (l, t, body) => notify({ level: l, title: t, body }));
});

// Called by the platform MCP server inside a Claude session (token from its environment, no browser origin).
route('POST', '/internal/platform-status', () => runtimeSnapshot({ activeSessions: sessions.active().length }), true);
route('POST', '/internal/restart', (_r, _u, b) => {
  const service = String(b?.service) as ServiceName;
  if (!SERVICE_NAMES.includes(service)) throw fail(400, `service must be one of ${SERVICE_NAMES.join(', ')}`);
  return requestRestart(service, String(b?.reason ?? ''), b?.conversationId ?? null);
}, true);
route('POST', '/internal/notify', (_r, _u, b) => {
  const level = ['info', 'success', 'warning', 'error', 'manual'].includes(b?.level) ? b.level : 'info';
  const conv = b?.conversationId ? store.get(b.conversationId) : undefined;
  const extra = { steps: Array.isArray(b?.steps) ? b.steps.map(String) : undefined, commands: Array.isArray(b?.commands) ? b.commands.map(String) : undefined };
  if (conv) sessions.get(conv).notice(level, String(b?.title ?? 'Notice'), String(b?.message ?? ''), extra);
  else notify({ level, title: String(b?.title ?? 'Notice'), body: String(b?.message ?? ''), ...extra });
  return { ok: true };
}, true);

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (d) => { data += d; if (data.length > 2_000_000) { reject(fail(413, 'Request too large')); req.destroy(); } });
    req.on('end', () => { if (!data) return resolve({}); try { resolve(JSON.parse(data)); } catch { reject(fail(400, 'Invalid JSON')); } });
    req.on('error', reject);
  });
}

function readRaw(req: http.IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (d: Buffer) => { size += d.length; if (size > max) { reject(fail(413, `The file is larger than ${max / 1024 / 1024} MB`)); req.destroy(); } else chunks.push(d); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  const originOk = !!origin && allowedOrigins().has(origin);
  const headers: Record<string, string> = { 'cache-control': 'no-store' };
  if (originOk) Object.assign(headers, { 'access-control-allow-origin': origin!, vary: 'Origin', 'access-control-allow-headers': 'content-type, x-ai-token, x-melon-project', 'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS' });
  const send = (code: number, body: unknown) => { res.writeHead(code, { ...headers, 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

  if (!hostAllowed(req.headers.host, SERVICE_PORT)) return send(403, { error: 'Host not allowed' });
  if (origin && !originOk) return send(403, { error: 'Origin not allowed' });
  if (req.method === 'OPTIONS') { res.writeHead(204, headers); return res.end(); }
  const url = new URL(req.url ?? '/', BASE_URL);

  if (url.pathname === '/health') return send(200, { ok: true, bootId: BOOT_ID });
  if (url.pathname === '/handshake') return originOk ? send(200, { token: TOKEN, bootId: BOOT_ID }) : send(403, { error: 'Open the AI Terminal from the dashboard' });
  if (req.headers['x-ai-token'] !== TOKEN) return send(401, { error: 'Missing or expired token (the service may have restarted); reconnecting fixes this' });

  if (url.pathname === '/events' && req.method === 'GET') {
    res.writeHead(200, { ...headers, 'content-type': 'text/event-stream', connection: 'keep-alive' });
    res.write(': connected\n\n'); // sends the headers now, so the browser knows the stream is open even when idle
    const since = Number(url.searchParams.get('since') ?? 0);
    const boot = url.searchParams.get('boot');
    if (boot !== BOOT_ID || (since && events.length && since < events[0].seq - 1) || since > seq) res.write(`data: ${JSON.stringify({ seq, type: 'resync', bootId: BOOT_ID })}\n\n`);
    else for (const ev of events) if (ev.seq > since) res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
    return;
  }

  // Project knowledge files travel as raw bytes, not JSON (PDFs and decks are often bigger than the JSON body limit).
  if (url.pathname === '/context/docs' && req.method === 'POST') {
    try {
      const buf = await readRaw(req, context.MAX_DOC_BYTES);
      return send(200, await context.addDoc(projectOf(req, url), url.searchParams.get('name') ?? '', buf, url.searchParams.get('description') ?? ''));
    } catch (e) { return send((e as any).status ?? 500, { error: (e as Error).message }); }
  }
  // Images pasted or dropped into a chat message: raw bytes in, the saved image back out for the thumbnails.
  if (url.pathname === '/attachments' && req.method === 'POST') {
    try {
      return send(200, attachments.addImage(url.searchParams.get('name') ?? '', await readRaw(req, attachments.MAX_IMAGE_BYTES)));
    } catch (e) { return send((e as any).status ?? 500, { error: (e as Error).message }); }
  }
  const rawImage = req.method === 'GET' && url.pathname.match(/^\/attachments\/([^/]+)\/raw$/);
  if (rawImage) {
    try {
      const img = attachments.findImage(rawImage[1]);
      res.writeHead(200, { ...headers, 'content-type': img.mime, 'cache-control': 'private, max-age=86400' });
      return fs.createReadStream(img.file).pipe(res);
    } catch (e) { return send((e as any).status ?? 500, { error: (e as Error).message }); }
  }
  // A file path in a reply, clicked in the chat: the browser shows it from a blob in a new tab.
  if (url.pathname === '/local-file' && req.method === 'GET') {
    try {
      const f = localFiles.openable(url.searchParams.get('path') ?? '');
      res.writeHead(200, { ...headers, 'content-type': f.mime, 'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(f.name)}` });
      return fs.createReadStream(f.file).pipe(res);
    } catch (e) { return send((e as any).status ?? 500, { error: (e as Error).message }); }
  }
  const rawDoc = req.method === 'GET' && url.pathname.match(/^\/context\/docs\/([^/]+)\/raw$/);
  if (rawDoc) {
    try {
      const d = context.getDoc(projectOf(req, url), rawDoc[1]);
      res.writeHead(200, { ...headers, 'content-type': context.mimeOf(d.ext), 'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(d.name)}` });
      return fs.createReadStream(context.absPath(d.file)).pipe(res);
    } catch (e) { return send((e as any).status ?? 500, { error: (e as Error).message }); }
  }

  const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
  if (!r) return send(404, { error: 'Not found' });
  if (r.internal && origin) return send(403, { error: 'Internal endpoint' });
  try {
    const body = ['POST', 'PUT', 'PATCH'].includes(req.method!) ? await readBody(req) : {};
    const params = url.pathname.match(r.re)!.slice(1);
    send(200, (await r.fn(req, url, body, params)) ?? { ok: true });
  } catch (e) {
    const status = (e as any).status ?? ((e as any).code === 'CLI_MISSING' ? 412 : (e as any).code === 'ENOENT' ? 404 : 500);
    send(status, { error: (e as Error).message, code: (e as any).code });
  }
});

// ---- boot ----

store.loadAll();

// Anything left half-way by a previous crash or restart is closed off honestly.
const marker = readJson<{ at: string; conversations: string[]; resume?: { convId: string; viewer?: string; reason: string } | null } | null>(RESTART_MARKER, null);
const freshMarker = !!marker && Date.now() - Date.parse(marker.at) < 10 * 60_000;
// The conversation whose task included this restart picks up where it left off (verify, then summarise).
const resumeConv = freshMarker && marker!.resume && store.get(marker!.resume.convId) ? marker!.resume : null;
for (const meta of store.list()) {
  const c = store.get(meta.id)!;
  let touched = false;
  for (const it of c.items) {
    if (it.kind === 'tool' && it.status === 'running') { it.status = 'error'; it.result = 'Interrupted: the AI Terminal service restarted before this finished.'; touched = true; }
    if (it.kind === 'tool' && it.background === 'running') { it.background = 'stopped'; touched = true; }
    if (it.kind === 'permission' && it.status === 'pending') { it.status = 'expired'; touched = true; }
    if (it.kind === 'assistant' && it.streaming) { it.streaming = false; touched = true; }
  }
  const resuming = resumeConv?.convId === c.id;
  const restarted = resuming || (freshMarker && marker!.conversations.includes(c.id));
  if (restarted || touched) {
    c.items.push({
      id: newId(), at: new Date().toISOString(), kind: 'notice', resolved: null,
      level: restarted ? 'success' : 'warning',
      title: restarted ? 'AI Terminal Service Restart Completed' : 'Session interrupted',
      body: c.auto?.tools === 'autofix'
        ? 'The AI Terminal service restarted before this review finished. The run\'s review is marked as failed after its time limit; start it again with "Review now" in Run history.'
        : c.auto
        ? 'The AI Terminal service restarted before this automatic run finished. Run the export again to get a new answer.'
        : resuming
        ? 'The AI Terminal service restarted and is running again. Claude continues the task automatically (verifying the change and finishing the summary).'
        : restarted
          ? 'The AI Terminal service restarted and is running again. The Claude turn that was in progress was interrupted; send a message to continue — Claude Code resumes this conversation from its saved session.'
          : 'The AI Terminal service stopped while Claude was working, so that turn did not finish. Send a message to continue; the saved Claude session is resumed.',
    });
    store.save(c, true);
  }
}
if (marker) try { fs.unlinkSync(RESTART_MARKER); } catch { /* gone */ }

server.listen(SERVICE_PORT, '127.0.0.1', () => {
  writeJson(SERVICE_FILE, { pid: process.pid, port: SERVICE_PORT, startedAt: new Date().toISOString(), supervised: process.env.AI_SUPERVISED === '1' });
  console.log(`AI Terminal service on ${BASE_URL} (working directory ${workingDir()})`);
  qaHealth().then((h) => console.log(h.up ? 'QA dashboard API is reachable' : 'QA dashboard API is not running (the AI Terminal works without it)'));
  // Chats that were waiting for the usage limit to reset keep waiting (or continue now, if it reset in the meantime).
  for (const meta of store.list()) if (meta.autoContinue) sessions.get(store.get(meta.id)!).armContinue?.();
  if (resumeConv) setTimeout(() => {
    try {
      sessions.get(store.get(resumeConv.convId)!).send(
        '(Automatic message) The AI Terminal service restarted as part of your task and is running again. Continue where you left off: verify the change now works, then finish with your summary.',
        resumeConv.viewer);
    } catch (e) { console.error(`Could not continue the conversation after the restart: ${(e as Error).message}`); }
  }, 1500);
});
server.on('error', (e) => { console.error(`AI Terminal service cannot listen on ${SERVICE_PORT}: ${(e as Error).message}`); process.exit(1); });

function shutdown() {
  store.flushAll();
  sessions.shutdown();
  try { if (readJson<{ pid?: number }>(SERVICE_FILE, {}).pid === process.pid) fs.unlinkSync(SERVICE_FILE); } catch { /* gone */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (e) => { console.error('Uncaught error (service keeps running):', e); });
