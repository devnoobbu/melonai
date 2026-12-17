import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ChildProcess } from 'node:child_process';
import { REPO_ROOT, RUNTIME_DIR, PermissionMode, getConfig, workingDir, writeJson } from './config';
import { spawnCli, rememberModels, normaliseModels } from './cli';
import { systemPrompt } from './prompts';
import * as store from './store';
import { Conversation, Item, NoticeAction, NoticeLevel, redact, redactValue, clipText } from './store';
import { CodexSession } from './codex-session';
import { viewerContext } from './viewer';
import { Attachment, attachmentNote } from './attachments';
import * as autofix from './auto-fix-policy';
import { isLimitText, limitResetTime } from './limit-wait';

// 'background': the reply is finished but commands / agents Claude started in the background are still running.
export type SessionStatus = 'idle' | 'starting' | 'running' | 'waiting' | 'stopping' | 'background';
export interface BgTask { id: string; description: string; type: string; toolUseId: string | null; startedAt: string }
export type Emit = (type: string, payload: Record<string, unknown>) => void;

const TSX_CLI = require.resolve('tsx/cli', { paths: [REPO_ROOT] });
const MCP_SCRIPT = path.join(__dirname, 'platform-mcp.ts');
const FILE_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const PLATFORM_TOOLS = ['mcp__platform__platform_status', 'mcp__platform__notify_user', 'mcp__platform__restart_service'];
// The project's own read-only checks never need an approval: type check, dashboard build and the headless UI check.
// Listed for both shells: a rule for Bash does not cover the same command run through PowerShell.
const READ_ONLY_CHECKS = ['node ai-terminal/tools/check-ui.cjs:*', 'node ai-terminal/tools/test-case.cjs show:*', 'npx tsc --noEmit:*', 'npm run dashboard:build', 'npm --prefix dashboard run build:*'];
const PRE_APPROVED = ['Bash', 'PowerShell'].flatMap((shell) => READ_ONLY_CHECKS.map((c) => `${shell}(${c})`));
// The QA database and its backups are never edited through the file tools, whatever the permission mode.
// The QA databases and AI Terminal data: the platform's data/ and every project's data/.
const DENY_RULES = ['Edit(./data/**)', 'Write(./data/**)', 'MultiEdit(./data/**)', 'Edit(./projects/*/data/**)', 'Write(./projects/*/data/**)', 'MultiEdit(./projects/*/data/**)'];
const SILENCE_WARN_MS = 10 * 60_000;
// Usage limit: continue this long after the reset time, or this long from now when the CLI did not say when it resets.
const LIMIT_GRACE_MS = Number(process.env.AI_LIMIT_GRACE_MS ?? 30_000);
const LIMIT_UNKNOWN_RESET_MS = 30 * 60_000;
// A continued turn stopped again this quickly made no progress; after this many in a row the chat stops trying.
const LIMIT_NO_PROGRESS_MS = 2 * 60_000;
const LIMIT_MAX_ATTEMPTS = 5;
const CONTINUE_MESSAGE = '(Automatic message) Your usage limit has reset. Continue where you left off and finish the task. If my last message was not answered yet, answer it now.';
// The Temp folder by its long name: Windows hands out an 8.3 short name (C:\Users\ABCDEF~1.XYZ\...), and the CLI asks
// before every read of a short-name path. Claude also gets it as an extra working dir, so its scratch files need no approval.
const TEMP_DIR = (() => { try { return fs.realpathSync.native(os.tmpdir()); } catch { return os.tmpdir(); } })();

interface Pending { itemId: string; input: any; suggestions: any[] }

/** Turns the CLI's error text into an actionable notice. */
function classifyError(text: string): { level: NoticeLevel; title: string; body: string; actions?: NoticeAction[] } | null {
  const t = text.toLowerCase();
  if (/oauth|not logged in|log in|login|authenticat|unauthori[sz]ed|401|invalid api key|credential/.test(t) && !/refreshing it or exited mid-refresh/.test(t)) {
    return { level: 'manual', title: 'Claude Code authentication required', body: `${text}\n\nLog in again from AI Integration (side menu) → Claude Code Setup Manager, then retry.`, actions: [{ label: 'Open AI Integration', action: 'open-settings' }, { label: 'Retry', action: 'retry', kind: 'primary' }] };
  }
  if (/refreshing it or exited mid-refresh/.test(t)) {
    return { level: 'warning', title: 'Claude Code login is being refreshed', body: `${text}\n\nAnother Claude Code process (e.g. the desktop app) was refreshing the login at the same moment. Wait a minute and retry.`, actions: [{ label: 'Retry', action: 'retry', kind: 'primary' }] };
  }
  if (isLimitText(text) || /limit reached|rate.?limit|quota|too many requests|429|overloaded/.test(t)) {
    return { level: 'warning', title: 'Subscription usage limit reached', body: `${text}\n\nThis comes from your Claude subscription. Wait until the limit resets (or pick a smaller model) and retry.`, actions: [{ label: 'Retry', action: 'retry' }] };
  }
  if (/model/.test(t) && /(not (found|available|supported|allowed)|invalid|does not have access|unknown)/.test(t)) {
    return { level: 'error', title: 'Model not available', body: `${text}\n\nPick another model in the model selector; your subscription may not include this one.` };
  }
  if (/eacces|eperm|permission denied/.test(t)) return { level: 'error', title: 'File permission error', body: text };
  return null;
}

export class ClaudeSession {
  proc: ChildProcess | null = null;
  status: SessionStatus = 'idle';
  private buf = '';
  private stderrTail = '';
  private pending = new Map<string, Pending>();
  private controlWaiters = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private toolItems = new Map<string, string>();
  private fileExisted = new Map<string, boolean>();
  private streaming = new Map<string, string[]>(); // message id -> streaming assistant item ids (in order)
  private currentStream: string | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private silenceTimer: NodeJS.Timeout | null = null;
  private seq = 0;
  private stopRequested = false;
  private gotInit = false;
  private resumeTried: string | null = null;
  private lastUserText: string | null = null;
  private lastViewer: string | undefined;
  get viewer() { return this.lastViewer; }
  private taskTools = new Map<string, string>(); // background task id -> tool_use id that started it
  private endedTasks: { id: string; description: string; status: string }[] = [];
  private limitEvent: any = null; // the "rejected" rate-limit event of the current turn
  private limitAttempts = 0;
  private continueTimer: NodeJS.Timeout | null = null;
  tasks: BgTask[] = [];
  rawLog: string[] = [];
  rateLimit: any = null;
  pid: number | null = null;

  constructor(public conv: Conversation, private emit: Emit, private service: { url: string; token: string }) {}

  // ---- events to the browser ----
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

  // ---- process ----
  private write(obj: unknown) {
    const line = JSON.stringify(obj);
    this.raw('>', line);
    this.proc?.stdin?.write(line + '\n');
  }

  private control(subtype: string, extra: Record<string, unknown> = {}, timeoutMs = 15000): Promise<any> {
    if (!this.proc) return Promise.reject(new Error('Claude Code is not running for this conversation'));
    const id = `ctl_${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.controlWaiters.delete(id); reject(new Error(`Claude Code did not answer "${subtype}" in time`)); }, timeoutMs);
      this.controlWaiters.set(id, { resolve, reject, timer });
      this.write({ type: 'control_request', request_id: id, request: { subtype, ...extra } });
    });
  }

  private spawnArgs(resume: string | null) {
    const c = this.conv;
    if (c.auto?.tools === 'autofix') {
      // Auto-review of a failed run: the project's system prompt plus the review rules, no MCP servers (no restarts), and
      // nothing pre-approved: every tool request goes to onControlRequest, where the auto-fix policy answers it at once.
      const args = [
        '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
        '--permission-prompt-tool', 'stdio', '--permission-mode', 'default',
        '--append-system-prompt', `${systemPrompt(c.mode, 'claude', c.project)}\n\n${c.auto.system}`,
        // User settings only: they hold the security-guard hook, while the project's settings pre-approve Edit, Write and
        // any "npx playwright" command, which would go around the policy.
        '--setting-sources', 'user', '--strict-mcp-config', '--add-dir', TEMP_DIR,
        '--disallowedTools', ...DENY_RULES, 'WebFetch', 'WebSearch', 'Agent', 'Task',
      ];
      if (c.model) args.push('--model', c.model);
      return args;
    }
    if (c.auto) {
      // Automatic run: its own system prompt, no tools at all (it only writes text), no MCP servers, nothing to resume.
      const args = [
        '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
        '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--system-prompt', c.auto.system,
      ];
      if (c.model) args.push('--model', c.model);
      return args;
    }
    const promptFile = path.join(RUNTIME_DIR, `prompt-${c.id}.md`); // per chat: chats of different projects get different prompts
    fs.writeFileSync(promptFile, systemPrompt(c.mode, 'claude', c.project));
    const mcpFile = path.join(RUNTIME_DIR, `mcp-${c.id}.json`);
    writeJson(mcpFile, {
      mcpServers: {
        platform: {
          type: 'stdio', command: process.execPath, args: [TSX_CLI, MCP_SCRIPT],
          env: { AI_TERMINAL_URL: this.service.url, AI_TERMINAL_TOKEN: this.service.token, AI_CONVERSATION_ID: c.id, MELON_PROJECT: c.project ?? '' },
        },
      },
    });
    const args = [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--permission-prompt-tool', 'stdio', '--permission-mode', c.permissionMode,
      '--append-system-prompt', fs.readFileSync(promptFile, 'utf8'),
      '--mcp-config', mcpFile,
      '--add-dir', TEMP_DIR,
      '--allowedTools', ...PLATFORM_TOOLS, ...PRE_APPROVED,
      '--disallowedTools', ...DENY_RULES,
    ];
    if (c.model) args.push('--model', c.model);
    if (resume) args.push('--resume', resume);
    return args;
  }

  private ensureProcess(): void {
    if (this.proc) return;
    const resume = this.conv.sessionId;
    this.resumeTried = resume;
    this.gotInit = false;
    this.stderrTail = '';
    this.buf = '';
    this.stopRequested = false;
    this.setStatus('starting');
    // MELON_PROJECT: the helper tools (ai-terminal/tools/*.cjs) call the dashboard API for this chat's project.
    const proc = spawnCli(this.spawnArgs(resume), { cwd: workingDir(), stdio: ['pipe', 'pipe', 'pipe'], env: { TEMP: TEMP_DIR, TMP: TEMP_DIR, MELON_PROJECT: this.conv.project ?? '' } });
    this.proc = proc;
    this.pid = proc.pid ?? null;
    this.raw('!', `spawned pid ${proc.pid}${resume ? ` --resume ${resume}` : ''}`);
    proc.stdout!.on('data', (d) => this.onData(String(d)));
    proc.stderr!.on('data', (d) => { this.stderrTail = (this.stderrTail + d).slice(-4000); this.raw('!', String(d)); });
    proc.stdin!.on('error', () => { /* process went away; handled in exit */ });
    proc.on('error', (e) => this.onExit(proc, null, e));
    proc.on('exit', (code) => this.onExit(proc, code, null));
    // The SDK handshake: also gives the model list and account type for this CLI version.
    this.control('initialize', {}, 60000).then((r) => rememberModels(normaliseModels(r?.models))).catch(() => { /* older CLIs: not fatal */ });
  }

  private onExit(proc: ChildProcess, code: number | null, err: Error | null) {
    if (this.proc !== proc) return;
    this.proc = null; this.pid = null;
    this.clearTimers();
    for (const [, w] of this.controlWaiters) { clearTimeout(w.timer); w.reject(new Error('Claude Code exited')); }
    this.controlWaiters.clear();
    this.expirePending('Claude Code exited');
    for (const [, itemId] of this.toolItems) {
      const it = store.findItem(this.conv, itemId);
      if (it?.kind === 'tool' && it.status === 'running') this.patch(itemId, { status: 'error', result: 'Interrupted: Claude Code stopped before this finished.' } as any);
      else if (it?.kind === 'tool' && it.background === 'running') this.patch(itemId, { background: 'stopped' } as any);
    }
    this.finishStreams();
    // Background work runs inside the CLI process, so it ends with it.
    if (this.tasks.length) this.notice('warning', 'Background work stopped', `Claude Code exited, so these background tasks ended before they finished:\n${this.tasks.map((t) => `• ${t.description}`).join('\n')}`);
    this.endedTasks = [];
    this.tasks = [];
    this.emit('conv.tasks', { convId: this.conv.id, tasks: [] });
    const wasWorking = this.status === 'running' || this.status === 'waiting' || this.status === 'starting';
    const stopped = this.stopRequested;
    this.setStatus('idle');
    if (err) {
      const missing = (err as any).code === 'ENOENT';
      this.notice('error', missing ? 'Claude Code is not installed' : 'Claude Code could not start', missing ? 'The Claude Code executable was not found.' : err.message,
        { actions: [{ label: 'Open AI Integration', action: 'open-settings' }] });
      return;
    }
    if (!wasWorking || stopped) return;
    const tail = this.stderrTail.trim();
    // A saved session that cannot be resumed (deleted, different machine): start a fresh one, and say so.
    if (!this.gotInit && this.resumeTried && /no conversation found|session.*not found|could not resume|invalid session/i.test(tail)) {
      this.conv.sessionId = null;
      store.save(this.conv);
      this.notice('warning', 'Previous session could not be resumed', `Claude Code could not resume session ${this.resumeTried}: ${tail.slice(0, 300)}\n\nA new session was started. The messages above are still shown here, but Claude does not remember them.`);
      if (this.lastUserText) { this.ensureProcess(); this.writeUser(this.lastUserText + this.viewerContext(this.lastViewer)); this.setStatus('running'); }
      return;
    }
    if (!this.conv.auto && isLimitText(tail)) return this.waitForLimit(tail, 0);
    const known = classifyError(tail);
    if (known) this.notice(known.level, known.title, known.body, { actions: known.actions });
    else this.notice('error', 'Claude Code execution stopped unexpectedly', `The Claude Code process exited with code ${code} while it was working.${tail ? `\n\n${tail}` : ''}`,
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
      if (this.status === 'running') this.notice('warning', 'No output from Claude Code for 10 minutes', 'Claude Code is still running but has not produced output for 10 minutes. It may be running a long command, or it may be stuck.', { actions: [{ label: 'Stop', action: 'stop', kind: 'danger' }] });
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
      if (m.type !== 'stream_event') this.raw('<', line);
      try { this.handle(m); } catch (e) { this.raw('!', `handler error: ${(e as Error).message}`); }
    }
    if (this.status === 'running') this.armSilenceWatch();
  }

  // ---- stream-json protocol ----
  private handle(m: any) {
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          // A second init on a live process is a turn the CLI started by itself (e.g. to report a finished background task).
          if (this.gotInit && (this.status === 'idle' || this.status === 'background')) this.autoTurn();
          this.gotInit = true;
          if (m.session_id && m.session_id !== this.conv.sessionId) {
            if (this.resumeTried && m.session_id !== this.resumeTried) this.raw('!', `resume returned a different session id ${m.session_id}`);
            this.conv.sessionId = m.session_id;
          }
          this.conv.resolvedModel = m.model ?? null;
          store.save(this.conv);
          this.emit('conv.updated', { conv: store.meta(this.conv) });
          const failed = (m.mcp_servers ?? []).find((s: any) => s.name === 'platform' && s.status === 'failed');
          if (failed) this.notice('warning', 'Platform tools unavailable', 'The restart / status tools did not start for this session, so Claude cannot coordinate restarts. Restart requests will need to be done by hand.');
        } else if (m.subtype === 'background_tasks_changed' || m.subtype === 'task_started' || m.subtype === 'task_notification') {
          this.onTaskEvent(m);
        } else if (m.subtype === 'compact_boundary') {
          this.notice('info', 'Conversation compacted', 'Claude Code summarised the earlier part of this conversation to free up context.');
        }
        return;
      case 'stream_event': return this.onStreamEvent(m);
      case 'assistant': return this.onAssistant(m);
      case 'user': return this.onUser(m);
      case 'control_request': return this.onControlRequest(m);
      case 'control_response': {
        const id = m.response?.request_id;
        const w = id && this.controlWaiters.get(id);
        if (!w) return;
        clearTimeout(w.timer); this.controlWaiters.delete(id);
        if (m.response.subtype === 'error') w.reject(new Error(m.response.error ?? 'Request failed')); else w.resolve(m.response.response ?? {});
        return;
      }
      case 'control_cancel_request': {
        const p = this.pending.get(m.request_id);
        if (p) { this.pending.delete(m.request_id); this.patch(p.itemId, { status: 'expired' } as any); }
        return;
      }
      case 'rate_limit_event':
        this.rateLimit = m.rate_limit_info ?? null;
        if (this.rateLimit?.status === 'rejected') this.limitEvent = this.rateLimit;
        this.emit('conv.ratelimit', { convId: this.conv.id, info: this.rateLimit });
        return;
      case 'result': return this.onResult(m);
    }
  }

  private onStreamEvent(m: any) {
    if (m.parent_tool_use_id) return; // sub-agent internals are summarised by their tool results
    const ev = m.event;
    if (ev?.type === 'message_start') { this.currentStream = null; return; }
    if (ev?.type === 'content_block_start' && ev.content_block?.type === 'text') {
      const msgId = m.message_id ?? ev.message?.id ?? 'current';
      const item = this.push({ kind: 'assistant', text: '', streaming: true } as any);
      const list = this.streaming.get(msgId) ?? [];
      list.push(item.id);
      this.streaming.set(msgId, list);
      this.currentStream = item.id;
      return;
    }
    if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && this.currentStream) {
      const it = store.findItem(this.conv, this.currentStream);
      if (it?.kind === 'assistant') { it.text += ev.delta.text; this.emit('item.delta', { convId: this.conv.id, itemId: it.id, text: ev.delta.text }); }
      return;
    }
    if (ev?.type === 'content_block_stop') this.currentStream = null;
  }

  private onAssistant(m: any) {
    if (this.status === 'idle' || this.status === 'background') this.autoTurn();
    const msg = m.message ?? {};
    const parent = m.parent_tool_use_id ?? null;
    for (const block of msg.content ?? []) {
      if (block.type === 'text' && !parent) {
        const text = redact(String(block.text ?? '')); // stored copy: secrets Claude quotes are masked too
        // Pair the final text with the item that was streamed for it, else (no partial events) add it now.
        const pendingIds = [...this.streaming.values()].flat().filter((id) => (store.findItem(this.conv, id) as any)?.streaming);
        const target = pendingIds[0];
        if (target) this.patch(target, { text, streaming: false } as any);
        else if (text.trim()) this.push({ kind: 'assistant', text } as any);
        if ((m.error || m.is_api_error_message) && !isLimitText(text)) { // the limit is handled once, when the turn ends
          const known = classifyError(text);
          if (known) this.notice(known.level, known.title, known.body, { actions: known.actions });
        }
      } else if (block.type === 'tool_use') {
        const input = redactValue(block.input ?? {});
        const fp = input?.file_path ?? input?.notebook_path;
        if (FILE_TOOLS.has(block.name) && typeof fp === 'string') this.fileExisted.set(block.id, fs.existsSync(path.resolve(workingDir(), fp)));
        const item = this.push({ kind: 'tool', toolUseId: block.id, name: block.name, input, status: 'running', parent, ...(input?.run_in_background === true ? { background: 'running' } : {}) } as any);
        this.toolItems.set(block.id, item.id);
      }
    }
  }

  private onUser(m: any) {
    const content = m.message?.content;
    if (!Array.isArray(content)) return;
    const metas: any[] = m.tool_result_meta ?? [];
    for (const block of content) {
      if (block.type !== 'tool_result') continue;
      const itemId = this.toolItems.get(block.tool_use_id);
      if (!itemId) continue;
      const raw = typeof block.content === 'string' ? block.content
        : Array.isArray(block.content) ? block.content.map((c: any) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n') : '';
      const meta = metas.find((x) => x.id === block.tool_use_id);
      const denied = meta?.permission_decision?.decision === 'reject' || /rejected|denied/i.test(meta?.non_execution_kind ?? '');
      const status = denied ? 'denied' : block.is_error ? 'error' : 'done';
      this.patch(itemId, { status, result: clipText(redact(raw)) } as any);
      const it = store.findItem(this.conv, itemId);
      if (status === 'done' && it?.kind === 'tool' && FILE_TOOLS.has(it.name)) {
        const fp = it.input?.file_path ?? it.input?.notebook_path;
        if (typeof fp === 'string') {
          const rel = path.relative(workingDir(), path.resolve(workingDir(), fp)).split(path.sep).join('/');
          const action = it.name === 'Write' ? (this.fileExisted.get(it.toolUseId) ? 'written' : 'created') : 'edited';
          store.noteFileChange(this.conv, rel, action);
          this.emit('conv.files', { convId: this.conv.id, changedFiles: this.conv.changedFiles });
        }
      }
    }
  }

  private onControlRequest(m: any) {
    const req = m.request ?? {};
    if (req.subtype !== 'can_use_tool') {
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `Unsupported request: ${req.subtype}` } });
      return;
    }
    const input = req.input ?? {};
    if (this.conv.auto?.tools === 'autofix') return void this.autofixDecide(m.request_id, req.tool_name, input);
    const item = this.push({
      kind: 'permission', requestId: m.request_id, toolName: req.tool_name, input: redactValue(input),
      description: redact(String(req.description ?? req.title ?? '')), reason: redact(String(req.decision_reason ?? '')),
      status: 'pending', canAlways: Array.isArray(req.permission_suggestions) && req.permission_suggestions.length > 0,
    } as any);
    this.pending.set(m.request_id, { itemId: item.id, input, suggestions: req.permission_suggestions ?? [] });
    this.setStatus('waiting');
  }

  /** Auto-fix session: nobody is there to approve, so the policy answers right away. Refusals stay visible in the chat. */
  private async autofixDecide(requestId: string, toolName: string, input: any) {
    let d: autofix.Decision;
    try { d = await autofix.decide(toolName, input, !!this.conv.auto?.edits, this.conv.project ?? ''); } catch (e) { d = { allow: false, message: `Policy error: ${(e as Error).message}` }; }
    const fp = input?.file_path ?? input?.notebook_path;
    if (d.allow && FILE_TOOLS.has(toolName) && typeof fp === 'string') {
      try { autofix.snapshot(this.conv.id, fp); } catch (e) { d = { allow: false, message: `Could not keep a copy of ${fp} before the change: ${(e as Error).message}` }; }
    }
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: d.allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: d.message } } });
    if (!d.allow) this.push({
      kind: 'permission', requestId, toolName, input: redactValue(input), description: 'Refused by the auto-fix policy', reason: d.message,
      status: 'rejected', canAlways: false, decidedAt: new Date().toISOString(),
    } as any);
  }

  private expirePending(why: string) {
    for (const [, p] of this.pending) this.patch(p.itemId, { status: 'expired', reason: why } as any);
    this.pending.clear();
  }

  private finishStreams() {
    for (const ids of this.streaming.values()) for (const id of ids) {
      const it = store.findItem(this.conv, id);
      if (it?.kind === 'assistant' && it.streaming) this.patch(id, { streaming: false } as any);
    }
    this.streaming.clear();
    this.currentStream = null;
  }

  private onResult(m: any) {
    this.finishStreams();
    this.expirePending('The turn ended');
    const isError = !!m.is_error;
    this.conv.costUsd += Number(m.total_cost_usd ?? 0) || 0;
    this.push({ kind: 'result', ok: !isError, durationMs: Number(m.duration_ms ?? 0), costUsd: m.total_cost_usd ?? null, turns: Number(m.num_turns ?? 0), text: isError ? redact(String(m.result ?? m.subtype ?? 'Error')) : undefined, model: this.conv.resolvedModel ?? undefined, ...(this.tasks.length ? { background: this.tasks.length } : {}) } as any);
    if (isError && !this.stopRequested) {
      const text = String(m.result ?? m.errors?.join('\n') ?? m.subtype ?? '');
      const known = classifyError(text);
      if (!this.conv.auto && (isLimitText(text) || this.limitEvent)) this.waitForLimit(text, Number(m.duration_ms ?? 0));
      else if (known) this.notice(known.level, known.title, known.body, { actions: known.actions });
      else if (m.subtype === 'error_max_turns') this.notice('warning', 'Turn limit reached', 'Claude stopped after the maximum number of turns. Send "continue" to go on.');
    }
    if (!isError) this.limitAttempts = 0;
    this.limitEvent = null;
    this.stopRequested = false;
    this.clearTimers();
    this.setStatus(this.tasks.length ? 'background' : 'idle');
    this.emit('conv.updated', { conv: store.meta(this.conv) });
    if (this.conv.auto) this.close(); // one prompt, one answer: nothing more will be sent
    else this.armIdleClose();
  }

  /** Closes the idle CLI after a while, but never while background work is still running inside it. */
  private armIdleClose() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.tasks.length || this.status !== 'idle') return;
    this.idleTimer = setTimeout(() => this.close(), getConfig().idleMinutes * 60_000);
  }

  /** The CLI started a turn by itself (it does so when a background task finishes, to report on it). */
  private autoTurn() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.setStatus('running');
    this.armSilenceWatch();
  }

  // ---- usage limit: wait for the reset, then continue the conversation by itself ----
  private waitForLimit(text: string, durationMs: number) {
    this.limitAttempts = durationMs < LIMIT_NO_PROGRESS_MS ? this.limitAttempts + 1 : 1;
    const retry: NoticeAction[] = [{ label: 'Retry', action: 'retry', kind: 'primary' }];
    if (!getConfig().autoContinueOnLimit) {
      const known = classifyError(text);
      this.notice('warning', known?.title ?? 'Subscription usage limit reached', known?.body ?? text, { actions: retry });
      return;
    }
    if (this.limitAttempts > LIMIT_MAX_ATTEMPTS) {
      this.limitAttempts = 0;
      this.notice('error', 'Stopped waiting for the usage limit', `${text}\n\nThe chat continued ${LIMIT_MAX_ATTEMPTS} times after the limit reset and was stopped again straight away each time, so it will not try again by itself.`, { actions: retry });
      return;
    }
    const now = Date.now();
    const reset = limitResetTime(text, this.limitEvent, now);
    const at = new Date(reset ? reset + LIMIT_GRACE_MS : now + LIMIT_UNKNOWN_RESET_MS);
    const n = this.notice('warning', 'Usage limit reached: continuing automatically',
      `${text}\n\nThis chat continues by itself at ${at.toLocaleString()}${reset ? ', just after the limit resets' : ' (Claude Code did not say when the limit resets, so it tries then)'}. The dashboard can be closed, but the AI Terminal service must keep running; if the laptop is asleep, it continues when it wakes up.`,
      { actions: [{ label: 'Continue now', action: 'continue-now' }, { label: 'Do not continue', action: 'cancel-continue' }] });
    this.conv.autoContinue = { at: at.toISOString(), noticeId: n.id, viewer: this.lastViewer, attempts: this.limitAttempts };
    store.save(this.conv, true);
    this.emit('conv.updated', { conv: store.meta(this.conv) });
    this.armContinue();
  }

  /** (Re)starts the wait; also called at boot for a wait saved before a service restart. */
  armContinue() {
    if (this.continueTimer) clearTimeout(this.continueTimer);
    this.continueTimer = null;
    const w = this.conv.autoContinue;
    if (!w) return;
    this.limitAttempts = w.attempts;
    const left = Date.parse(w.at) - Date.now();
    // Short steps against the wall clock, so time the laptop spends asleep is not added to the wait.
    this.continueTimer = setTimeout(() => (left <= 60_000 ? this.continueAfterLimit() : this.armContinue()), Math.min(Math.max(left, 0), 60_000));
  }

  private continueAfterLimit() {
    const w = this.conv.autoContinue;
    if (!w) return;
    if (!getConfig().autoContinueOnLimit) return this.endLimitWait('Not continued: turned off in Settings');
    if (this.status !== 'idle' && this.status !== 'background') { this.continueTimer = setTimeout(() => this.continueAfterLimit(), 60_000); return; }
    this.continueWith(w, 'Continued automatically');
  }

  private continueWith(w: store.AutoContinue, resolved: string) {
    this.endLimitWait(resolved);
    try { this.send(CONTINUE_MESSAGE, w.viewer); } catch (e) { this.notice('error', 'Could not continue automatically', `${(e as Error).message}\n\nSend a message to continue.`); }
  }

  continueNow() {
    const w = this.conv.autoContinue;
    if (w) this.continueWith(w, 'Continued by you');
  }

  cancelContinue() { this.endLimitWait('Not continued: cancelled by you'); }

  private endLimitWait(resolved: string) {
    if (this.continueTimer) clearTimeout(this.continueTimer);
    this.continueTimer = null;
    const w = this.conv.autoContinue;
    if (!w) return;
    this.conv.autoContinue = null;
    this.patch(w.noticeId, { resolved } as any);
    store.save(this.conv, true);
    this.emit('conv.updated', { conv: store.meta(this.conv) });
  }

  // ---- background tasks (commands run with run_in_background, background agents) ----
  private onTaskEvent(m: any) {
    if (m.subtype === 'task_started') {
      if (!m.tool_use_id) return;
      this.taskTools.set(m.task_id, m.tool_use_id);
      const t = this.tasks.find((x) => x.id === m.task_id);
      if (t && !t.toolUseId) { t.toolUseId = m.tool_use_id; this.setTasks(this.tasks); }
      if (m.is_backgrounded) this.patchTool(m.tool_use_id, 'running');
      return;
    }
    if (m.subtype === 'task_notification') {
      const t = this.tasks.find((x) => x.id === m.task_id);
      if (t && !this.endedTasks.some((e) => e.id === t.id)) this.endedTasks.push({ id: t.id, description: t.description, status: String(m.status ?? 'completed') });
      const toolUseId = m.tool_use_id ?? this.taskTools.get(m.task_id);
      if (toolUseId) this.patchTool(toolUseId, String(m.status ?? 'completed'));
      return;
    }
    // background_tasks_changed: the CLI's full list of what is still running.
    const now = new Date().toISOString();
    const list: BgTask[] = (Array.isArray(m.tasks) ? m.tasks : []).map((x: any) => {
      const prev = this.tasks.find((t) => t.id === x.task_id);
      return { id: String(x.task_id), description: redact(String(x.description || x.task_type || 'Background task')), type: String(x.task_type ?? ''), toolUseId: prev?.toolUseId ?? this.taskTools.get(x.task_id) ?? null, startedAt: prev?.startedAt ?? now };
    });
    for (const t of this.tasks) if (!list.some((x) => x.id === t.id) && !this.endedTasks.some((e) => e.id === t.id)) this.endedTasks.push({ id: t.id, description: t.description, status: 'completed' });
    this.setTasks(list);
  }

  private patchTool(toolUseId: string, background: string) {
    const itemId = this.toolItems.get(toolUseId);
    if (itemId) this.patch(itemId, { background } as any);
  }

  private setTasks(list: BgTask[]) {
    const had = this.tasks.length;
    this.tasks = list;
    this.emit('conv.tasks', { convId: this.conv.id, tasks: list });
    if (list.length && this.status === 'idle') this.setStatus('background');
    if (list.length || !had) return;
    // Everything finished: say so in the chat, so "done" is never ambiguous.
    const ended = this.endedTasks.splice(0);
    const bad = ended.filter((e) => e.status !== 'completed');
    const replying = this.status !== 'background' && this.status !== 'idle';
    if (ended.length) this.notice(bad.length ? 'warning' : 'success', bad.length ? 'Background work ended with problems' : 'Background work finished',
      `${ended.map((e) => `• ${e.description} — ${e.status}`).join('\n')}${replying ? '' : '\n\nClaude Code usually follows up with a short report on the results.'}`);
    if (this.status === 'background') this.setStatus('idle');
    this.armIdleClose();
  }

  /** Stops one background task, or all of them. */
  async stopTask(taskId?: string) {
    const ids = taskId ? [taskId] : this.tasks.map((t) => t.id);
    let stopped = 0;
    for (const id of ids) {
      try { await this.control('stop_task', { task_id: id }, 10000); stopped++; } catch (e) { this.raw('!', `stop_task ${id}: ${(e as Error).message}`); }
    }
    return { stopped };
  }

  // ---- actions ----
  private writeUser(text: string) {
    this.write({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: this.conv.sessionId ?? '' });
  }

  private viewerContext(origin?: string) { return viewerContext(origin); }

  send(text: string, viewerOrigin?: string, attachments: Attachment[] = []) {
    if (this.status === 'running' || this.status === 'waiting' || this.status === 'starting') throw Object.assign(new Error('Claude is still working on the previous message. Wait for it or press Stop.'), { status: 409 });
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.endLimitWait('Not needed: you sent a message');
    this.limitEvent = null;
    this.push({ kind: 'user', text, ...(attachments.length ? { attachments } : {}) } as any);
    if (this.conv.title === 'New chat') {
      this.conv.title = text.replace(/\s+/g, ' ').trim().slice(0, 60) || 'New chat';
      store.save(this.conv);
    }
    // The CLI gets the image paths with the text; the chat bubble shows only the text and thumbnails.
    this.lastUserText = text + attachmentNote(attachments);
    this.lastViewer = viewerOrigin;
    this.ensureProcess();
    this.writeUser(this.lastUserText + this.viewerContext(viewerOrigin));
    this.setStatus('running');
    this.armSilenceWatch();
    this.emit('conv.updated', { conv: store.meta(this.conv) });
  }

  retry() {
    const last = [...this.conv.items].reverse().find((i) => i.kind === 'user') as { text: string; attachments?: Attachment[] } | undefined;
    if (!last) throw Object.assign(new Error('Nothing to retry'), { status: 400 });
    this.send(last.text, this.lastViewer, last.attachments ?? []);
  }

  async interrupt() {
    if (!this.proc || this.status === 'idle') return { stopped: false };
    if (this.status === 'background') return { stopped: (await this.stopTask()).stopped > 0 };
    this.stopRequested = true;
    this.setStatus('stopping');
    this.expirePending('Stopped by the user');
    try {
      await this.control('interrupt', {}, 8000);
    } catch {
      // No answer: end the process. The session is on disk, so the next message resumes it.
      this.proc?.kill();
    }
    return { stopped: true };
  }

  decide(requestId: string, decision: 'allow' | 'allowAlways' | 'deny', opts: { message?: string; answers?: Record<string, string> } = {}) {
    const p = this.pending.get(requestId);
    if (!p) throw Object.assign(new Error('This request is no longer waiting for an answer'), { status: 409 });
    this.pending.delete(requestId);
    let response: any;
    if (decision === 'deny') {
      response = { behavior: 'deny', message: opts.message?.trim() || 'The user rejected this action in the AI Terminal.' };
    } else {
      const updatedInput = opts.answers ? { ...p.input, answers: opts.answers } : p.input;
      response = { behavior: 'allow', updatedInput };
      // "Always allow" only lasts for this session: suggested rules are not written to settings files.
      if (decision === 'allowAlways' && p.suggestions.length) response.updatedPermissions = p.suggestions.map((s: any) => ({ ...s, destination: 'session' }));
    }
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    this.patch(p.itemId, { status: decision === 'deny' ? 'rejected' : 'approved', decidedAt: new Date().toISOString() } as any);
    if (!this.pending.size && this.status === 'waiting') this.setStatus('running');
  }

  async setModel(model: string) {
    this.conv.model = model;
    store.save(this.conv);
    if (this.proc) await this.control('set_model', { model: model || 'default' });
    this.emit('conv.updated', { conv: store.meta(this.conv) });
  }

  async setPermissionMode(mode: PermissionMode) {
    this.conv.permissionMode = mode;
    store.save(this.conv);
    if (this.proc) await this.control('set_permission_mode', { mode });
    this.emit('conv.updated', { conv: store.meta(this.conv) });
  }

  /** Closes the CLI gracefully (end of input). The conversation stays resumable. */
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
    if (this.continueTimer) clearTimeout(this.continueTimer); // a saved wait is picked up again at the next boot
    this.continueTimer = null;
    this.stopRequested = true;
    try { this.proc?.kill(); } catch { /* gone */ }
  }
}

/** What the service needs from a session, whichever CLI runs it. */
export interface AgentSession {
  conv: Conversation; proc: ChildProcess | null; status: SessionStatus; pid: number | null;
  tasks: BgTask[]; rawLog: string[]; rateLimit: any; readonly viewer: string | undefined;
  notice(level: NoticeLevel, title: string, body: string, extra?: { steps?: string[]; commands?: string[]; actions?: NoticeAction[] }): Item;
  send(text: string, viewerOrigin?: string, attachments?: Attachment[]): void;
  retry(): void;
  interrupt(): Promise<{ stopped: boolean }>;
  stopTask(taskId?: string): Promise<{ stopped: number }>;
  decide(requestId: string, decision: 'allow' | 'allowAlways' | 'deny', opts?: { message?: string; answers?: Record<string, string> }): void;
  setModel(model: string): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  close(): void;
  kill(): void;
  // Usage-limit wait: Claude Code sessions only.
  armContinue?(): void;
  continueNow?(): void;
  cancelContinue?(): void;
}

export class SessionManager {
  sessions = new Map<string, AgentSession>();
  constructor(private emit: Emit, private service: { url: string; token: string }) {}

  /** Exactly one session object (and so at most one CLI process) per conversation. */
  get(conv: Conversation): AgentSession {
    let s = this.sessions.get(conv.id);
    if (!s) {
      s = conv.engine === 'codex' ? new CodexSession(conv, this.emit, this.service) : new ClaudeSession(conv, this.emit, this.service);
      this.sessions.set(conv.id, s);
    }
    return s;
  }
  peek(id: string) { return this.sessions.get(id); }
  drop(id: string) { const s = this.sessions.get(id); if (s) { s.kill(); this.sessions.delete(id); } }
  active() { return [...this.sessions.values()].filter((s) => s.status !== 'idle'); }
  running() { return [...this.sessions.values()].filter((s) => s.proc); }
  shutdown() { for (const s of this.sessions.values()) s.kill(); }
}
