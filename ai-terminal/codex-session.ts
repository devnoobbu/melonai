import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ChildProcess } from 'node:child_process';
import { REPO_ROOT, PermissionMode, getConfig, workingDir } from './config';
import { spawnCodex, rememberCodexModels, normaliseCodexModels, CLIENT_INFO } from './codex-cli';
import { systemPrompt } from './prompts';
import { viewerContext } from './viewer';
import { Attachment, attachmentNote } from './attachments';
import * as store from './store';
import { Conversation, Item, NoticeAction, NoticeLevel, redact, redactValue, clipText } from './store';
import type { BgTask, Emit, SessionStatus } from './session';

// Drives the official Codex CLI through "codex app-server": JSON-RPC over stdio (JSONL, no "jsonrpc" field on the wire).
// Same contract as ClaudeSession: one process per conversation, streamed answers, approval cards, resumable threads.

const TSX_CLI = require.resolve('tsx/cli', { paths: [REPO_ROOT] });
const MCP_SCRIPT = path.join(__dirname, 'platform-mcp.ts');
const SILENCE_WARN_MS = 10 * 60_000;
const TEMP_DIR = (() => { try { return fs.realpathSync.native(os.tmpdir()); } catch { return os.tmpdir(); } })();

/** A TOML value for a "-c key=value" override (a JSON string or array is valid TOML too). */
const toml = (v: unknown): string => {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(toml).join(', ')}]`;
  return `{ ${Object.entries(v as Record<string, unknown>).map(([k, x]) => `${k} = ${toml(x)}`).join(', ')} }`;
};

/**
 * The AI Terminal's permission modes in Codex terms (config.toml keys, stable across Codex versions):
 * default -> asks before edits and every command that is not known to be read-only; acceptEdits / auto -> edits and
 * commands inside the workspace sandbox run, Codex asks before anything outside it; plan -> read-only sandbox.
 */
export function codexPolicy(mode: PermissionMode): { approval: string; sandbox: string } {
  if (mode === 'plan') return { approval: 'on-request', sandbox: 'read-only' };
  if (mode === 'default') return { approval: 'untrusted', sandbox: 'workspace-write' };
  return { approval: 'on-request', sandbox: 'workspace-write' };
}

function classifyError(text: string): { level: NoticeLevel; title: string; body: string; actions?: NoticeAction[] } | null {
  const t = text.toLowerCase();
  if (/not logged in|log ?in|unauthori[sz]ed|401|invalid api key|authenticat|token.*expired|refresh token/.test(t)) {
    return { level: 'manual', title: 'Codex authentication required', body: `${text}\n\nLog in again from AI Integration (side menu) → Codex Setup Manager, then retry.`, actions: [{ label: 'Open AI Integration', action: 'open-settings' }, { label: 'Retry', action: 'retry', kind: 'primary' }] };
  }
  if (/usage limit|limit reached|rate.?limit|quota|too many requests|429/.test(t)) {
    return { level: 'warning', title: 'Codex usage limit reached', body: `${text}\n\nThis comes from your ChatGPT plan / OpenAI account. Wait until the limit resets (or pick a smaller model) and retry.`, actions: [{ label: 'Retry', action: 'retry' }] };
  }
  if (/model/.test(t) && /(not (found|available|supported|allowed)|invalid|does not (exist|have access)|unknown)/.test(t)) {
    return { level: 'error', title: 'Model not available', body: `${text}\n\nPick another model in the model selector; your account may not include this one.` };
  }
  if (/eacces|eperm|permission denied/.test(t)) return { level: 'error', title: 'File permission error', body: text };
  // ChatGPT-plan logins send every request to chatgpt.com; a network that blocks it fails like this after ~4 minutes of retries.
  if (/routing discovery timed out|stream disconnected|error sending request|connection (refused|reset)|dns error|timed out/.test(t)) {
    return {
      level: 'manual', title: 'Codex cannot reach OpenAI',
      body: `${text}\n\nCodex could not connect to its backend. When you are logged in with ChatGPT, Codex talks to chatgpt.com, and some networks (e.g. a company firewall) block that site. Try one of these:\n- Ask IT to allow chatgpt.com, or use another network / VPN.\n- Or log in with an OpenAI API key instead (it uses api.openai.com, billed per use on your OpenAI API account): run "codex login --with-api-key" in a terminal.\nThen press Retry.`,
      actions: [{ label: 'Open AI Integration', action: 'open-settings' }, { label: 'Retry', action: 'retry', kind: 'primary' }],
    };
  }
  return null;
}

interface Pending { itemId: string; legacy: boolean; rawId: string | number }
type Waiter = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

const cmdText = (c: unknown) => (Array.isArray(c) ? c.map(String).join(' ') : String(c ?? ''));
/** fileChange.changes: [{ path, kind, diff }] (kind is a string or { type }); legacy events use a { path: change } map. */
function changesOf(raw: any): { path: string; kind: string; diff: string }[] {
  if (Array.isArray(raw)) return raw.map((c) => ({ path: String(c.path ?? ''), kind: String(c.kind?.type ?? c.kind ?? 'update'), diff: String(c.diff ?? c.unified_diff ?? c.content ?? '') }));
  if (raw && typeof raw === 'object') return Object.entries<any>(raw).map(([p, c]) => ({ path: p, kind: String(c?.type ?? Object.keys(c ?? {})[0] ?? 'update'), diff: String(c?.unified_diff ?? c?.content ?? c?.update?.unified_diff ?? '') }));
  return [];
}

export class CodexSession {
  proc: ChildProcess | null = null;
  status: SessionStatus = 'idle';
  tasks: BgTask[] = []; // Codex has no background commands; kept for the shared session contract
  rawLog: string[] = [];
  rateLimit: any = null;
  pid: number | null = null;
  private buf = '';
  private stderrTail = '';
  private seq = 0;
  private waiters = new Map<string, Waiter>();
  private pending = new Map<string, Pending>();
  private toolItems = new Map<string, string>();   // Codex item id -> tool item id
  private textItems = new Map<string, string>();   // Codex agentMessage id -> assistant item id
  private planItem: string | null = null;
  private ready: Promise<string> | null = null;    // resolves to the thread id once the handshake and thread/start|resume are done
  private turnId: string | null = null;
  private turnStart = 0;
  private turnSteps = 0;
  private lastError: string | null = null;
  private retryNoticed = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private silenceTimer: NodeJS.Timeout | null = null;
  private stopRequested = false;
  private respawnAfterTurn = false;
  private lastViewer: string | undefined;
  get viewer() { return this.lastViewer; }

  constructor(public conv: Conversation, private emit: Emit, private service: { url: string; token: string }) {}

  // ---- events to the browser (same as ClaudeSession) ----
  private push(item: Omit<Item, 'id' | 'at'>) {
    const full = store.addItem(this.conv, item as any);
    this.emit('item.add', { convId: this.conv.id, item: full });
    return full;
  }
  private patch(itemId: string, patch: Partial<Item>) {
    const it = store.findItem(this.conv, itemId);
    if (!it) return;
    Object.assign(it, patch);
    store.save(this.conv);
    this.emit('item.update', { convId: this.conv.id, itemId, patch });
  }
  notice(level: NoticeLevel, title: string, body: string, extra: { steps?: string[]; commands?: string[]; actions?: NoticeAction[] } = {}) {
    return this.push({ kind: 'notice', level, title, body: redact(body), ...extra, resolved: null } as any);
  }
  private setStatus(s: SessionStatus) {
    this.status = s;
    this.emit('conv.status', { convId: this.conv.id, status: s, pid: this.pid });
  }
  private raw(dir: '>' | '<' | '!', line: string) {
    this.rawLog.push(`${new Date().toISOString().slice(11, 19)} ${dir} ${redact(line).slice(0, 4000)}`);
    if (this.rawLog.length > 400) this.rawLog.splice(0, this.rawLog.length - 400);
  }

  // ---- JSON-RPC ----
  private write(obj: unknown) {
    const line = JSON.stringify(obj);
    this.raw('>', line.length > 1500 ? `${line.slice(0, 1500)}… (${line.length} chars)` : line);
    this.proc?.stdin?.write(line + '\n');
  }
  private request(method: string, params: unknown, timeoutMs = 60000): Promise<any> {
    if (!this.proc) return Promise.reject(new Error('Codex is not running for this conversation'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(String(id)); reject(new Error(`Codex did not answer "${method}" in time`)); }, timeoutMs);
      this.waiters.set(String(id), { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  private spawnArgs() {
    const c = this.conv;
    const o: [string, unknown][] = [];
    if (c.auto) {
      // Automatic run: its own instructions, read-only, never asks, no MCP servers.
      o.push(['developer_instructions', `${c.auto.system}\n\nAnswer with text only. Do not run commands, read files or use any tool.`], ['approval_policy', 'never'], ['sandbox_mode', 'read-only']);
    } else {
      const p = codexPolicy(c.permissionMode);
      const plan = c.permissionMode === 'plan' ? '\n\nPLAN-ONLY MODE: read and plan, but do not change any file or run anything that changes state. End with the plan and wait for the user to approve it.' : '';
      o.push(
        ['developer_instructions', systemPrompt(c.mode, 'codex', c.project) + plan],
        ['approval_policy', p.approval], ['sandbox_mode', p.sandbox],
        // The QA API and the AI Terminal are on localhost; the project's helpers need to reach them. Temp holds scratch files.
        ['sandbox_workspace_write.network_access', true], ['sandbox_workspace_write.writable_roots', [TEMP_DIR]],
        // Without a Windows sandbox Codex silently downgrades workspace-write to read-only. "unelevated" needs no admin
        // rights and adds no system accounts or firewall rules (unlike "elevated").
        ...(process.platform === 'win32' ? [['windows.sandbox', 'unelevated'] as [string, unknown]] : []),
        ['mcp_servers.platform.command', process.execPath], ['mcp_servers.platform.args', [TSX_CLI, MCP_SCRIPT]],
        ['mcp_servers.platform.env', { AI_TERMINAL_URL: this.service.url, AI_TERMINAL_TOKEN: this.service.token, AI_CONVERSATION_ID: c.id, MELON_PROJECT: c.project ?? '' }],
      );
    }
    return ['app-server', ...o.flatMap(([k, v]) => ['-c', `${k}=${toml(v)}`])];
  }

  private ensureProcess() {
    if (this.proc) return;
    this.stderrTail = ''; this.buf = ''; this.stopRequested = false; this.turnId = null;
    this.setStatus('starting');
    const proc = spawnCodex(this.spawnArgs(), { cwd: workingDir(), stdio: ['pipe', 'pipe', 'pipe'], env: { TEMP: TEMP_DIR, TMP: TEMP_DIR, MELON_PROJECT: this.conv.project ?? '' } });
    this.proc = proc;
    this.pid = proc.pid ?? null;
    this.raw('!', `spawned codex app-server pid ${proc.pid}${this.conv.sessionId ? ` (thread ${this.conv.sessionId})` : ''}`);
    proc.stdout!.on('data', (d) => this.onData(String(d)));
    proc.stderr!.on('data', (d) => { this.stderrTail = (this.stderrTail + d).slice(-4000); this.raw('!', String(d)); });
    proc.stdin!.on('error', () => { /* process went away; handled in exit */ });
    proc.on('error', (e) => this.onExit(proc, null, e));
    proc.on('exit', (code) => this.onExit(proc, code, null));
    this.ready = this.handshake();
    this.ready.catch(() => { /* reported where it is awaited */ });
  }

  private async handshake(): Promise<string> {
    await this.request('initialize', { clientInfo: CLIENT_INFO }, 60000);
    this.write({ method: 'initialized', params: {} });
    this.request('model/list', { limit: 100 }).then((r) => rememberCodexModels(normaliseCodexModels(r))).catch(() => { /* older CLIs: not fatal */ });
    // Current plan usage for the project panel (later changes arrive as account/rateLimits/updated).
    this.request('account/rateLimits/read', {}).then((r) => { if (r?.rateLimits) this.onNotification('account/rateLimits/updated', r); }).catch(() => { /* not supported: not fatal */ });
    const base = { cwd: workingDir(), ...(this.conv.model ? { model: this.conv.model } : {}) };
    if (this.conv.sessionId) {
      try {
        const r = await this.request('thread/resume', { threadId: this.conv.sessionId, ...base });
        return this.onThread(r?.thread);
      } catch (e) {
        // A saved thread that cannot be resumed (deleted, other machine): start a fresh one, and say so.
        const old = this.conv.sessionId;
        this.conv.sessionId = null;
        store.save(this.conv);
        this.notice('warning', 'Previous session could not be resumed', `Codex could not resume thread ${old}: ${(e as Error).message.slice(0, 300)}\n\nA new thread was started. The messages above are still shown here, but Codex does not remember them.`);
      }
    }
    const r = await this.request('thread/start', base);
    return this.onThread(r?.thread);
  }

  private onThread(thread: any): string {
    const id = String(thread?.id ?? '');
    if (!id) throw new Error('Codex did not return a thread id');
    this.conv.sessionId = id;
    this.conv.resolvedModel = thread?.model ? String(thread.model) : this.conv.model || this.conv.resolvedModel;
    store.save(this.conv);
    this.emit('conv.updated', { conv: store.meta(this.conv) });
    return id;
  }

  private onExit(proc: ChildProcess, code: number | null, err: Error | null) {
    if (this.proc !== proc) return;
    this.proc = null; this.pid = null; this.ready = null; this.turnId = null;
    this.clearTimers();
    for (const [, w] of this.waiters) { clearTimeout(w.timer); w.reject(new Error('Codex exited')); }
    this.waiters.clear();
    this.expirePending('Codex exited');
    for (const [, itemId] of this.toolItems) {
      const it = store.findItem(this.conv, itemId);
      if (it?.kind === 'tool' && it.status === 'running') this.patch(itemId, { status: 'error', result: 'Interrupted: Codex stopped before this finished.' } as any);
    }
    this.finishStreams();
    const wasWorking = this.status === 'running' || this.status === 'waiting' || this.status === 'starting';
    const stopped = this.stopRequested;
    this.setStatus('idle');
    if (err) {
      const missing = (err as any).code === 'ENOENT';
      this.notice('error', missing ? 'Codex CLI is not installed' : 'Codex could not start', missing ? 'The Codex executable was not found.' : err.message, { actions: [{ label: 'Open AI Integration', action: 'open-settings' }] });
      return;
    }
    if (!wasWorking || stopped) return;
    const tail = this.stderrTail.trim();
    const known = classifyError(`${this.lastError ?? ''}\n${tail}`.trim());
    if (known) this.notice(known.level, known.title, known.body, { actions: known.actions });
    else this.notice('error', 'Codex execution stopped unexpectedly', `The Codex process exited with code ${code} while it was working.${tail ? `\n\n${tail}` : ''}`,
      { actions: [{ label: 'Retry', action: 'retry', kind: 'primary' }, { label: 'Open AI Integration', action: 'open-settings' }] });
  }

  private clearTimers() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.idleTimer = this.silenceTimer = null;
  }

  private armSilenceWatch() {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    if (this.status !== 'running') return;
    this.silenceTimer = setTimeout(() => {
      if (this.status === 'running') this.notice('warning', 'No output from Codex for 10 minutes', 'Codex is still running but has not produced output for 10 minutes. It may be running a long command, or it may be stuck.', { actions: [{ label: 'Stop', action: 'stop', kind: 'danger' }] });
    }, SILENCE_WARN_MS);
  }

  private onData(chunk: string) {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m: any;
      try { m = JSON.parse(line); } catch { this.raw('<', line); continue; }
      if (!/\/delta$|outputDelta$/i.test(String(m.method ?? ''))) this.raw('<', line);
      try { this.handle(m); } catch (e) { this.raw('!', `handler error: ${(e as Error).message}`); }
    }
    if (this.status === 'running') this.armSilenceWatch();
  }

  private handle(m: any) {
    if (m.method && m.id !== undefined && m.id !== null) return this.onServerRequest(m);
    if (m.method) return this.onNotification(m.method, m.params ?? {});
    const w = this.waiters.get(String(m.id));
    if (!w) return;
    clearTimeout(w.timer); this.waiters.delete(String(m.id));
    if (m.error) w.reject(new Error(m.error.message ?? 'Request failed')); else w.resolve(m.result ?? {});
  }

  // ---- notifications ----
  private onNotification(method: string, p: any) {
    switch (method) {
      case 'thread/started':
        if (p.thread?.id && !this.conv.sessionId) { this.conv.sessionId = String(p.thread.id); store.save(this.conv); }
        return;
      case 'turn/started':
        this.turnId = p.turn?.id ? String(p.turn.id) : this.turnId;
        if (this.status === 'idle') { this.setStatus('running'); this.armSilenceWatch(); }
        return;
      case 'item/started': return this.onItem(p.item ?? {}, false);
      case 'item/completed': return this.onItem(p.item ?? {}, true);
      case 'item/agentMessage/delta': {
        const delta = String(p.delta ?? '');
        if (!delta) return;
        const id = this.textItem(String(p.itemId ?? 'current'));
        const it = store.findItem(this.conv, id);
        if (it?.kind === 'assistant') { it.text += delta; this.emit('item.delta', { convId: this.conv.id, itemId: id, text: delta }); }
        return;
      }
      case 'turn/plan/updated': return this.onPlan(p);
      case 'error': {
        const msg = String(p.error?.message ?? p.message ?? 'Codex reported an error');
        if (p.willRetry) {
          this.raw('!', `retrying after: ${msg}`);
          if (!this.retryNoticed) {
            this.retryNoticed = true;
            this.notice('warning', 'Codex is retrying', `Codex had a problem talking to OpenAI and is retrying (it gives up after about 4 minutes): ${msg}`, { actions: [{ label: 'Stop', action: 'stop', kind: 'danger' }] });
          }
          return;
        }
        this.lastError = msg;
        return;
      }
      case 'account/rateLimits/updated':
        this.rateLimit = p.rateLimits ?? p;
        this.emit('conv.ratelimit', { convId: this.conv.id, info: this.rateLimit, engine: 'codex' });
        return;
      case 'turn/completed': return this.onTurnCompleted(p.turn ?? {});
    }
  }

  private textItem(codexId: string) {
    let id = this.textItems.get(codexId);
    if (!id) {
      id = this.push({ kind: 'assistant', text: '', streaming: true } as any).id;
      this.textItems.set(codexId, id);
    }
    return id;
  }

  private onItem(item: any, completed: boolean) {
    const type = String(item.type ?? '');
    const cid = String(item.id ?? '');
    if (type === 'agentMessage' || type === 'agent_message') {
      if (!completed) { this.textItem(cid); return; }
      const text = redact(String(item.text ?? ''));
      const id = this.textItems.get(cid);
      if (id) this.patch(id, { text, streaming: false } as any);
      else if (text.trim()) this.push({ kind: 'assistant', text } as any);
      this.textItems.delete(cid);
      return;
    }
    if (type === 'plan' && completed && item.text) { this.push({ kind: 'assistant', text: redact(String(item.text)) } as any); return; }
    if (type === 'contextCompaction' && completed) { this.notice('info', 'Conversation compacted', 'Codex summarised the earlier part of this conversation to free up context.'); return; }
    const tool = this.toolOf(type, item);
    if (!tool) return; // reasoning, user messages, review markers…
    let itemId = this.toolItems.get(cid);
    if (!itemId) {
      itemId = this.push({ kind: 'tool', toolUseId: cid, name: tool.name, input: redactValue(tool.input), status: 'running', parent: null } as any).id;
      this.toolItems.set(cid, itemId);
      this.turnSteps++;
    }
    if (!completed) return;
    const st = String(item.status ?? 'completed').toLowerCase();
    const denied = /declined|denied|rejected/.test(st);
    const failed = /fail|error/.test(st) || (typeof item.exitCode === 'number' && item.exitCode !== 0) || !!item.error;
    const status = denied ? 'denied' : failed ? 'error' : 'done';
    this.patch(itemId, { status, input: redactValue(tool.input), result: clipText(redact(tool.result())) } as any);
    if (type === 'fileChange' && status === 'done') {
      for (const ch of changesOf(item.changes)) {
        const rel = path.relative(workingDir(), path.resolve(workingDir(), ch.path)).split(path.sep).join('/');
        store.noteFileChange(this.conv, rel, /add|create/.test(ch.kind) ? 'created' : /delete|remove/.test(ch.kind) ? 'deleted' : 'edited');
      }
      this.emit('conv.files', { convId: this.conv.id, changedFiles: this.conv.changedFiles });
    }
  }

  /** Codex items shown as tool cards; names chosen so the UI renders them like Claude Code's tools. */
  private toolOf(type: string, item: any): { name: string; input: any; result: () => string } | null {
    switch (type) {
      case 'commandExecution': case 'command_execution':
        return { name: 'Shell', input: { command: cmdText(item.command), cwd: item.cwd }, result: () => String(item.aggregatedOutput ?? item.aggregated_output ?? '') + (typeof item.exitCode === 'number' && item.exitCode !== 0 ? `\n(exit code ${item.exitCode})` : '') };
      case 'fileChange': case 'file_change':
        return { name: 'ApplyPatch', input: { changes: changesOf(item.changes) }, result: () => changesOf(item.changes).map((c) => `${c.kind} ${c.path}`).join('\n') };
      case 'mcpToolCall': case 'mcp_tool_call':
        return {
          name: `mcp__${item.server}__${item.tool}`, input: item.arguments ?? {},
          result: () => item.error ? String(item.error?.message ?? item.error) : Array.isArray(item.result?.content) ? item.result.content.map((c: any) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n') : item.result ? JSON.stringify(item.result) : '',
        };
      case 'webSearch': case 'web_search':
        return { name: 'WebSearch', input: { query: String(item.query ?? '') }, result: () => '' };
      case 'imageView':
        return { name: 'ViewImage', input: { file_path: String(item.path ?? '') }, result: () => '' };
    }
    return null;
  }

  /** turn/plan/updated -> one checklist card per turn (shown like Claude Code's TodoWrite). */
  private onPlan(p: any) {
    const todos = (Array.isArray(p.plan) ? p.plan : []).map((s: any) => ({ content: redact(String(s.step ?? '')), status: /progress/i.test(s.status) ? 'in_progress' : /complete/i.test(s.status) ? 'completed' : 'pending' }));
    if (!todos.length) return;
    if (this.planItem) this.patch(this.planItem, { input: { todos } } as any);
    else this.planItem = this.push({ kind: 'tool', toolUseId: `plan-${this.turnId ?? this.seq}`, name: 'TodoWrite', input: { todos }, status: 'done', parent: null } as any).id;
  }

  // ---- approvals (server -> client requests) ----
  private onServerRequest(m: any) {
    const p = m.params ?? {};
    const v2 = m.method === 'item/commandExecution/requestApproval' || m.method === 'item/fileChange/requestApproval';
    const legacy = m.method === 'execCommandApproval' || m.method === 'applyPatchApproval';
    if (!v2 && !legacy) {
      this.write({ id: m.id, error: { code: -32601, message: `The AI Terminal does not support "${m.method}"` } });
      return;
    }
    const isCmd = m.method === 'item/commandExecution/requestApproval' || m.method === 'execCommandApproval';
    const known = this.toolItems.get(String(p.itemId ?? p.callId ?? ''));
    const knownInput = known ? (store.findItem(this.conv, known) as any)?.input : null;
    const input = isCmd
      ? { command: cmdText(p.command ?? knownInput?.command), cwd: p.cwd ?? knownInput?.cwd }
      : { changes: p.fileChanges ? changesOf(p.fileChanges) : knownInput?.changes ?? [], ...(p.grantRoot ? { grantRoot: p.grantRoot } : {}) };
    const item = this.push({
      kind: 'permission', requestId: String(m.id), toolName: isCmd ? 'Shell' : 'ApplyPatch', input: redactValue(input),
      description: isCmd ? 'Codex wants to run this command.' : p.grantRoot ? `Codex wants write access to ${p.grantRoot}.` : 'Codex wants to apply these file changes.',
      reason: redact(String(p.reason ?? '')), status: 'pending', canAlways: true,
    } as any);
    this.pending.set(String(m.id), { itemId: item.id, legacy, rawId: m.id });
    this.setStatus('waiting');
  }

  private expirePending(why: string) {
    for (const [, p] of this.pending) this.patch(p.itemId, { status: 'expired', reason: why } as any);
    this.pending.clear();
  }

  decide(requestId: string, decision: 'allow' | 'allowAlways' | 'deny', opts: { message?: string; answers?: Record<string, string> } = {}) {
    const p = this.pending.get(requestId);
    if (!p) throw Object.assign(new Error('This request is no longer waiting for an answer'), { status: 409 });
    this.pending.delete(requestId);
    // "Always allow" lasts for this Codex session only (acceptForSession); nothing is written to Codex's config.
    const value = p.legacy
      ? { allow: 'approved', allowAlways: 'approved_for_session', deny: 'denied' }[decision]
      : { allow: 'accept', allowAlways: 'acceptForSession', deny: 'decline' }[decision];
    this.write({ id: p.rawId, result: { decision: value } });
    const note = decision === 'deny' && opts.message?.trim() ? `Your note was not sent (Codex has no reply channel for a rejection): "${opts.message.trim()}". Send it as a message after this turn.` : undefined;
    this.patch(p.itemId, { status: decision === 'deny' ? 'rejected' : 'approved', decidedAt: new Date().toISOString(), ...(note ? { reason: note } : {}) } as any);
    if (!this.pending.size && this.status === 'waiting') this.setStatus('running');
  }

  // ---- turn end ----
  private finishStreams() {
    for (const id of this.textItems.values()) {
      const it = store.findItem(this.conv, id);
      if (it?.kind === 'assistant' && it.streaming) this.patch(id, { streaming: false } as any);
    }
    this.textItems.clear();
  }

  private onTurnCompleted(turn: any) {
    this.finishStreams();
    this.expirePending('The turn ended');
    const st = String(turn.status ?? 'completed');
    const errText = String(turn.error?.message ?? this.lastError ?? '');
    const ok = st === 'completed' || (st === 'interrupted' && this.stopRequested);
    this.push({ kind: 'result', ok, durationMs: this.turnStart ? Date.now() - this.turnStart : 0, costUsd: null, turns: this.turnSteps + 1, text: ok ? undefined : redact(st === 'interrupted' ? 'Interrupted' : errText || 'Codex reported an error'), model: this.conv.resolvedModel ?? (this.conv.model || undefined) } as any);
    if (!ok && !this.stopRequested) {
      const known = classifyError(errText);
      if (known) this.notice(known.level, known.title, known.body, { actions: known.actions });
    }
    this.turnId = null; this.planItem = null; this.lastError = null; this.turnSteps = 0;
    this.stopRequested = false;
    this.clearTimers();
    this.setStatus('idle');
    this.emit('conv.updated', { conv: store.meta(this.conv) });
    if (this.conv.auto || this.respawnAfterTurn) { this.respawnAfterTurn = false; this.close(); } // one prompt, one answer / new policy needs a new process
    else this.armIdleClose();
  }

  private armIdleClose() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.status !== 'idle') return;
    this.idleTimer = setTimeout(() => this.close(), getConfig().idleMinutes * 60_000);
  }

  // ---- actions ----
  send(text: string, viewerOrigin?: string, attachments: Attachment[] = []) {
    if (this.status === 'running' || this.status === 'waiting' || this.status === 'starting' || this.status === 'stopping') throw Object.assign(new Error('Codex is still working on the previous message. Wait for it or press Stop.'), { status: 409 });
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.push({ kind: 'user', text, ...(attachments.length ? { attachments } : {}) } as any);
    if (this.conv.title === 'New chat') {
      this.conv.title = text.replace(/\s+/g, ' ').trim().slice(0, 60) || 'New chat';
      store.save(this.conv);
    }
    this.lastViewer = viewerOrigin;
    this.lastError = null; this.retryNoticed = false; this.turnSteps = 0; this.turnStart = Date.now();
    this.ensureProcess();
    this.setStatus('running');
    this.armSilenceWatch();
    this.emit('conv.updated', { conv: store.meta(this.conv) });
    const proc = this.proc;
    this.ready!.then((threadId) => this.request('turn/start', {
      threadId, input: [{ type: 'text', text: text + attachmentNote(attachments, 'your image viewing tool') + viewerContext(viewerOrigin) }], ...(this.conv.model ? { model: this.conv.model } : {}),
    })).then((r) => { if (r?.turn?.id) this.turnId = String(r.turn.id); }).catch((e) => {
      if (this.proc !== proc || this.stopRequested) return; // the exit handler reports it
      const msg = (e as Error).message;
      const known = classifyError(msg);
      this.notice(known?.level ?? 'error', known?.title ?? 'Codex could not start the turn', known?.body ?? msg, { actions: known?.actions ?? [{ label: 'Retry', action: 'retry', kind: 'primary' }] });
      this.setStatus('idle');
      this.kill(); // a half-initialised app-server is not reused
    });
  }

  retry() {
    const last = [...this.conv.items].reverse().find((i) => i.kind === 'user') as { text: string; attachments?: Attachment[] } | undefined;
    if (!last) throw Object.assign(new Error('Nothing to retry'), { status: 400 });
    this.send(last.text, this.lastViewer, last.attachments ?? []);
  }

  async interrupt() {
    if (!this.proc || this.status === 'idle') return { stopped: false };
    this.stopRequested = true;
    this.setStatus('stopping');
    this.expirePending('Stopped by the user');
    try {
      if (!this.turnId || !this.conv.sessionId) throw new Error('no turn yet');
      await this.request('turn/interrupt', { threadId: this.conv.sessionId, turnId: this.turnId }, 8000);
    } catch {
      // No answer: end the process. The thread is saved by Codex, so the next message resumes it.
      this.proc?.kill();
    }
    return { stopped: true };
  }

  async stopTask(_taskId?: string) { return { stopped: 0 }; }

  async setModel(model: string) {
    // Applied with the next turn (turn/start carries the model), so no restart is needed.
    this.conv.model = model;
    store.save(this.conv);
    this.emit('conv.updated', { conv: store.meta(this.conv) });
  }

  async setPermissionMode(mode: PermissionMode) {
    // Approval policy and sandbox are fixed when the app-server starts: start a new one (same thread) for the next message.
    this.conv.permissionMode = mode;
    store.save(this.conv);
    if (this.proc) { if (this.status === 'idle') this.close(); else this.respawnAfterTurn = true; }
    this.emit('conv.updated', { conv: store.meta(this.conv) });
  }

  /** Closes the app-server gracefully (end of input). The thread stays resumable. */
  close() {
    this.clearTimers();
    if (!this.proc) return;
    this.stopRequested = true;
    try { this.proc.stdin?.end(); } catch { /* closed */ }
    const p = this.proc;
    setTimeout(() => { if (this.proc === p) p.kill(); }, 5000);
  }

  kill() {
    this.clearTimers();
    this.stopRequested = true;
    try { this.proc?.kill(); } catch { /* gone */ }
  }
}
