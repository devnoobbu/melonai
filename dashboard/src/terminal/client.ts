// Client for the local AI Terminal service (ai-terminal/service.ts). It is a separate process from the QA API, so the
// dashboard keeps working when it is not running, and the terminal keeps its sessions when the QA API restarts.

export const SERVICE_URL: string = (import.meta.env.VITE_AI_TERMINAL_URL as string | undefined) || 'http://127.0.0.1:3002';

export type WorkMode = 'qa' | 'dev';
export type Engine = 'claude' | 'codex';
export const ENGINE_NAME: Record<Engine, string> = { claude: 'Claude Code', codex: 'Codex' };
export type PermissionMode = 'default' | 'acceptEdits' | 'auto' | 'plan';
export type SessionStatus = 'idle' | 'starting' | 'running' | 'waiting' | 'stopping' | 'background';
export interface BgTask { id: string; description: string; type: string; toolUseId: string | null; startedAt: string }
export type NoticeLevel = 'info' | 'success' | 'warning' | 'approval' | 'error' | 'manual';
export interface NoticeAction { label: string; action: string; args?: Record<string, unknown>; kind?: 'primary' | 'danger' }

export type Item =
  | { id: string; kind: 'user'; at: string; text: string; attachments?: ImageRef[] }
  | { id: string; kind: 'assistant'; at: string; text: string; streaming?: boolean }
  | { id: string; kind: 'tool'; at: string; toolUseId: string; name: string; input: any; status: 'running' | 'done' | 'error' | 'denied'; result?: string; parent?: string | null; background?: string }
  | { id: string; kind: 'permission'; at: string; requestId: string; toolName: string; input: any; description: string; reason: string; status: 'pending' | 'approved' | 'rejected' | 'expired'; canAlways: boolean }
  | { id: string; kind: 'notice'; at: string; level: NoticeLevel; title: string; body: string; steps?: string[]; commands?: string[]; actions?: NoticeAction[]; resolved?: string | null }
  | { id: string; kind: 'result'; at: string; ok: boolean; durationMs: number; costUsd: number | null; turns: number; text?: string; model?: string; background?: number };

/** An image pasted or dropped into a message (saved by the service in data/ai-terminal/attachments). */
export interface ImageRef { id: string; name: string; ext?: string; size?: number }
export interface ChangedFile { path: string; action: 'edited' | 'created' | 'written' | 'deleted'; at: string; count: number }
export interface ConversationMeta {
  id: string; title: string; createdAt: string; updatedAt: string; project?: string; engine?: Engine; model: string; mode: WorkMode; permissionMode: PermissionMode;
  sessionId: string | null; resolvedModel: string | null; costUsd: number; preview: string; itemCount: number;
  auto?: { kind: string; label: string } | null; // an automatic run started by the dashboard: read-only
  autoContinue?: { at: string; noticeId: string } | null; // stopped by the usage limit: continues by itself at this time
}
export interface AutoRunState { status: SessionStatus; done: boolean; ok: boolean; text: string; error: string | null }
export interface SessionInfo { status: SessionStatus; pid: number | null; rateLimit: any; tasks?: BgTask[] }
/** items may be only the newest page; olderCount = items on the service before the first one here. */
export interface Conversation extends ConversationMeta { items: Item[]; olderCount?: number; changedFiles: ChangedFile[]; session: SessionInfo }
export interface Op { id: string; kind: string; title: string; status: 'running' | 'done' | 'failed' | 'cancelled'; startedAt: string; finishedAt: string | null; output: string; exitCode: number | null; needsInput: boolean }
export interface Notification { id: string; at: string; level: NoticeLevel; title: string; body: string; steps?: string[]; commands?: string[]; actions?: NoticeAction[]; resolved: string | null }
export interface AiConfig { cliPath: string; defaultModel: string; defaultEngine: Engine; codexPath: string; codexDefaultModel: string; defaultMode: WorkMode; defaultPermissionMode: PermissionMode; autoRestart: boolean; workingDir: string; idleMinutes: number; autoContinueOnLimit: boolean }
export interface ModelInfo { value: string; displayName: string; description: string; resolvedModel?: string }
export interface State {
  bootId: string; seq: number; pid: number; supervised: boolean; conversations: ConversationMeta[];
  sessions: Record<string, SessionInfo>; ops: Op[]; notifications: Notification[]; config: AiConfig; usage?: Usage | null; codexUsage?: CodexUsage | null;
}
/** Latest Codex plan usage (usedPercent is 0-100; resetsAt is unix seconds; primary = short window, secondary = weekly). */
export interface CodexUsage { at: string; planType: string | null; windows: Record<string, { usedPercent: number; windowMins: number | null; resetsAt: number }> }
/** Latest subscription usage reported by Claude Code (utilization is a 0-1 fraction; resetsAt is unix seconds). */
export interface Usage {
  at: string; status: string | null; rateLimitType: string | null; resetsAt: number | null;
  windows: Record<string, { utilization: number; resetsAt: number }>;
}
export interface CliStatus {
  installed: boolean; path: string | null; source: string | null; version: string | null; launches: boolean; error: string | null;
  auth: { loggedIn: boolean; method: string; subscriptionType: string; provider: string; email?: string } | null; authError: string | null; platform: string;
}
export interface SupervisedService { name: string; label: string; status: string; pid: number | null; port: number; managed: boolean; lastExit: string | null }
export interface SetupStatus {
  cli: CliStatus; service: { running: boolean; pid: number; port: number; supervised: boolean; bootId: string };
  supervisor: { running: boolean; mode: string | null; services: SupervisedService[] }; config: AiConfig;
}
export interface Runtime {
  supervisor: { mode: string; services: SupervisedService[] } | null;
  services: { name: 'qa-backend' | 'dashboard-ui' | 'ai-terminal'; label: string; port: number; up: boolean; managed: boolean; reload: string }[];
  activeAutomationRunId: number | null; activeClaudeSessions: number; autoRestart: boolean;
}
export interface Project { name: string; root: string; git: { isRepo: boolean; root: string | null; branch: string | null; changes: { status: string; path: string }[] }; recent: { path: string; mtime: string }[] }
export interface FileEntry { name: string; dir: boolean; path: string; heavy: boolean }
export interface ContextDoc { id: string; name: string; ext: string; size: number; description: string; uploadedAt: string; file: string; text: string | null; textError?: string }

export interface CommandPlanView { title: string; description: string; display: string; manual: string[] }
export interface SetupPlans { install: CommandPlanView; update: CommandPlanView; login: CommandPlanView; logout?: CommandPlanView; platform: string }

let token: string | null = null;

export class ServiceDown extends Error {}

async function handshake() {
  let r: Response;
  try { r = await fetch(`${SERVICE_URL}/handshake`, { cache: 'no-store' }); } catch { throw new ServiceDown('The AI Terminal service is not running.'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `Handshake failed (${r.status})`);
  token = j.token;
  return j as { token: string; bootId: string };
}

export async function call<T = any>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
  if (!token) await handshake();
  let r: Response;
  try {
    r = await fetch(`${SERVICE_URL}${path}`, {
      method, cache: 'no-store',
      headers: { 'x-ai-token': token!, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ServiceDown('The AI Terminal service is not reachable.');
  }
  if (r.status === 401 && !retried) { token = null; return call<T>(method, path, body, true); } // service restarted: new token
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error ?? r.statusText), { status: r.status, code: j.code });
  return j as T;
}

/** Binary request (project knowledge files): same token handling as call(), but raw bytes instead of JSON. */
async function rawCall(method: string, path: string, body?: Blob, retried = false): Promise<Response> {
  if (!token) await handshake();
  let r: Response;
  try {
    r = await fetch(`${SERVICE_URL}${path}`, { method, cache: 'no-store', headers: { 'x-ai-token': token!, ...(body ? { 'content-type': 'application/octet-stream' } : {}) }, body });
  } catch {
    throw new ServiceDown('The AI Terminal service is not reachable.');
  }
  if (r.status === 401 && !retried) { token = null; return rawCall(method, path, body, true); }
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error(j.error ?? r.statusText), { status: r.status }); }
  return r;
}

export const ai = {
  state: () => call<State>('GET', '/state'),
  setup: (force = false) => call<SetupStatus>('GET', `/setup/status${force ? '?force=1' : ''}`),
  latest: () => call<{ installed: string | null; latest: string | null; updateAvailable: boolean; checkedAt: string }>('GET', '/setup/latest'),
  plans: () => call<SetupPlans>('GET', '/setup/plans'),
  install: () => call<Op>('POST', '/setup/install', { confirm: true }),
  update: () => call<Op>('POST', '/setup/update', { confirm: true }),
  login: () => call<Op>('POST', '/setup/login', {}),
  logout: () => call<Op>('POST', '/setup/logout', { confirm: true }),
  opInput: (id: string, text: string) => call('POST', `/ops/${id}/input`, { text }),
  opCancel: (id: string) => call('POST', `/ops/${id}/cancel`, {}),
  config: () => call<AiConfig>('GET', '/config'),
  saveConfig: (c: Partial<AiConfig>) => call<AiConfig>('PUT', '/config', c),
  models: (force = false, engine: Engine = 'claude') => call<{ models: ModelInfo[] }>('GET', `/models?engine=${engine}${force ? '&force=1' : ''}`),
  // Codex CLI setup: the same flow as Claude Code's, on its own endpoints.
  codexSetup: (force = false) => call<{ cli: CliStatus; config: AiConfig }>('GET', `/setup/codex/status${force ? '?force=1' : ''}`),
  codexLatest: () => call<{ installed: string | null; latest: string | null; updateAvailable: boolean; checkedAt: string }>('GET', '/setup/codex/latest'),
  codexPlans: () => call<SetupPlans>('GET', '/setup/codex/plans'),
  codexInstall: () => call<Op>('POST', '/setup/codex/install', { confirm: true }),
  codexUpdate: () => call<Op>('POST', '/setup/codex/update', { confirm: true }),
  codexLogin: () => call<Op>('POST', '/setup/codex/login', {}),
  // page: the newest `limit` items, or the `limit` items before the item `before` (cursor)
  conversation: (id: string, page: { limit?: number; before?: string } = {}) => {
    const q = new URLSearchParams();
    if (page.limit) q.set('limit', String(page.limit));
    if (page.before) q.set('before', page.before);
    const qs = q.toString();
    return call<Conversation>('GET', `/conversations/${id}${qs ? `?${qs}` : ''}`);
  },
  create: (b: { engine?: Engine; model?: string; mode?: WorkMode; permissionMode?: PermissionMode }) => call<Conversation>('POST', '/conversations', b),
  patch: (id: string, b: Partial<Pick<ConversationMeta, 'title' | 'engine' | 'model' | 'mode' | 'permissionMode'>>) => call<ConversationMeta>('PATCH', `/conversations/${id}`, b),
  remove: (id: string) => call('DELETE', `/conversations/${id}`),
  // viewer: the dashboard address the user is on, so Claude knows whether UI changes show live (dev) or need a build.
  send: (id: string, text: string, attachments: ImageRef[] = []) => call('POST', `/conversations/${id}/messages`, { text, attachments, viewer: location.origin }),
  uploadImage: async (file: Blob, name: string) => (await rawCall('POST', `/attachments?name=${encodeURIComponent(name)}`, file)).json() as Promise<ImageRef>,
  imageBlob: async (id: string) => (await rawCall('GET', `/attachments/${id}/raw`)).blob(),
  stop: (id: string) => call('POST', `/conversations/${id}/stop`, {}),
  stopTask: (id: string, taskId: string) => call('POST', `/conversations/${id}/tasks/${encodeURIComponent(taskId)}/stop`, {}),
  retry: (id: string) => call('POST', `/conversations/${id}/retry`, {}),
  decide: (id: string, req: string, decision: 'allow' | 'allowAlways' | 'deny', extra: { message?: string; answers?: Record<string, string> } = {}) =>
    call('POST', `/conversations/${id}/permissions/${encodeURIComponent(req)}`, { decision, ...extra }),
  noticeAction: (convId: string, itemId: string, action: string, args?: Record<string, unknown>) => call('POST', `/conversations/${convId}/notices/${itemId}`, { action, args }),
  notificationAction: (id: string, action: string, args?: Record<string, unknown>) => call('POST', `/notifications/${id}`, { action, args }),
  raw: (id: string) => call<{ lines: string[]; sessionId: string | null }>('GET', `/conversations/${id}/raw`),
  project: () => call<Project>('GET', '/project'),
  files: (path: string) => call<FileEntry[]>('GET', `/files?path=${encodeURIComponent(path)}`),
  file: (path: string) => call<{ path: string; size: number; content: string | null; note?: string }>('GET', `/file?path=${encodeURIComponent(path)}`),
  runtime: () => call<Runtime>('GET', '/runtime'),
  docs: () => call<{ docs: ContextDoc[]; allowed: string[]; maxBytes: number }>('GET', '/context/docs'),
  uploadDoc: async (file: File) => (await rawCall('POST', `/context/docs?name=${encodeURIComponent(file.name)}`, file)).json() as Promise<ContextDoc>,
  patchDoc: (id: string, b: { description: string }) => call<ContextDoc>('PATCH', `/context/docs/${id}`, b),
  removeDoc: (id: string) => call('DELETE', `/context/docs/${id}`),
  docText: (id: string) => call<{ content: string | null; note?: string | null; truncated?: boolean }>('GET', `/context/docs/${id}/text`),
  docBlob: async (id: string) => (await rawCall('GET', `/context/docs/${id}/raw`)).blob(),
  localFileBlob: async (path: string) => (await rawCall('GET', `/local-file?path=${encodeURIComponent(path)}`)).blob(),
  autoRun: (b: { kind: string; label: string; title: string; system: string; prompt: string }) => call<{ id: string }>('POST', '/auto-runs', b),
  autoRunState: (id: string) => call<AutoRunState>('GET', `/auto-runs/${id}`),
  autoRunNote: (id: string, b: { level: 'info' | 'success' | 'warning' | 'error'; title: string; body: string }) => call('POST', `/auto-runs/${id}/note`, b),
  restart: (service: string, confirm = false) => call<{ outcome: string; message: string; reasons?: string[] }>('POST', '/restart', { service, confirm }),
};

// ---- live events: Server-Sent Events read with fetch (so the token travels in a header), with replay and bounded retries ----

export type ConnState = 'connecting' | 'online' | 'reconnecting' | 'offline';
export interface ServiceEvent { seq: number; type: string; [k: string]: any }

const MAX_ATTEMPTS = 8;

export class EventStream {
  private seq = 0;
  private boot = '';
  private abort: AbortController | null = null;
  private attempts = 0;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private onEvent: (e: ServiceEvent) => void, private onState: (s: ConnState, info?: string) => void, private onResync: () => Promise<{ seq: number; bootId: string }>) {}

  start() { this.closed = false; this.attempts = 0; this.loop(); }
  stop() { this.closed = true; this.abort?.abort(); if (this.timer) clearTimeout(this.timer); }
  /** Manual reconnect after the bounded retries gave up. */
  retry() { this.stop(); this.start(); }

  private schedule(info: string) {
    if (this.closed) return;
    this.attempts++;
    if (this.attempts > MAX_ATTEMPTS) { this.onState('offline', info); return; }
    const delay = Math.min(15000, 500 * 2 ** this.attempts);
    this.onState('reconnecting', `${info} — retry ${this.attempts}/${MAX_ATTEMPTS} in ${Math.round(delay / 1000)}s`);
    this.timer = setTimeout(() => this.loop(), delay);
  }

  private async loop() {
    if (this.closed) return;
    this.onState(this.attempts ? 'reconnecting' : 'connecting');
    try {
      if (!token || !this.boot) {
        const h = await handshake();
        if (h.bootId !== this.boot) { const s = await this.onResync(); this.seq = s.seq; this.boot = s.bootId; }
      }
      this.abort = new AbortController();
      const r = await fetch(`${SERVICE_URL}/events?since=${this.seq}&boot=${this.boot}`, { headers: { 'x-ai-token': token! }, signal: this.abort.signal, cache: 'no-store' });
      if (r.status === 401) { token = null; this.boot = ''; throw new Error('Service restarted'); }
      if (!r.ok || !r.body) throw new Error(`Event stream failed (${r.status})`);
      this.attempts = 0;
      this.onState('online');
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
          if (!data) continue;
          const ev = JSON.parse(data) as ServiceEvent;
          if (ev.type === 'resync') {
            const s = await this.onResync();
            this.seq = s.seq; this.boot = s.bootId;
            continue;
          }
          if (ev.seq <= this.seq) continue;
          this.seq = ev.seq;
          this.onEvent(ev);
        }
      }
      throw new Error('Connection closed');
    } catch (e) {
      if (this.closed) return;
      const down = e instanceof ServiceDown || e instanceof TypeError;
      if (down) { token = null; this.boot = ''; }
      this.schedule(down ? 'AI Terminal service unreachable' : (e as Error).message);
    }
  }
}

/** Status of the QA API's view of the AI Terminal (works when the service is down). */
export async function qaSideStatus(): Promise<{ service: { running: boolean }; cli: CliStatus; supervisor: { running: boolean } } | null> {
  try { const r = await fetch('/api/ai-terminal/status'); return r.ok ? r.json() : null; } catch { return null; }
}
export async function startServiceFromQa(): Promise<{ started: boolean; message: string }> {
  const r = await fetch('/api/ai-terminal/start', { method: 'POST' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? r.statusText);
  return j;
}
