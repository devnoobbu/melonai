#!/usr/bin/env node
// Stand-in for the Claude Code CLI in tests: speaks the same stream-json protocol (init, partial text, tool use,
// can_use_tool permission requests, set_model, interrupt, result) with scripted behaviour chosen by the message text.
const fs = require('node:fs');
const crypto = require('node:crypto');
const readline = require('node:readline');

const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

if (args[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  const loggedIn = process.env.FAKE_CLAUDE_AUTH !== 'out';
  console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none', apiProvider: 'firstParty', subscriptionType: loggedIn ? 'pro' : null, email: 'secret@example.com', orgId: 'org-secret' }));
  process.exit(loggedIn ? 0 : 1);
}
if (args[0] === 'auth' && args[1] === 'login') { console.log('Opening browser to sign in: https://claude.ai/oauth/authorize?code=fake'); setTimeout(() => process.exit(0), 300); return; }
if (args[0] === 'auth' && args[1] === 'logout') { console.log('Successfully logged out from your Anthropic account.'); process.exit(0); }
if (args[0] === 'update') { console.log('Current version: 9.9.9\nClaude Code is up to date'); process.exit(0); }
if (!args.includes('-p')) { console.error('interactive mode not supported by the fake'); process.exit(2); }

const resume = arg('--resume');
if (resume === 'missing-session') { console.error(`No conversation found with session ID: ${resume}`); process.exit(1); }
let model = arg('--model') || 'default';
const sessionId = resume || crypto.randomUUID();
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const MODELS = [
  { value: 'default', resolvedModel: 'fake-opus', displayName: 'Default (recommended)', description: 'Fake default' },
  { value: 'sonnet', resolvedModel: 'fake-sonnet', displayName: 'Sonnet', description: 'Fake sonnet' },
];
const resolved = () => (MODELS.find((m) => m.value === model) || { resolvedModel: model }).resolvedModel;

let pendingPermission = null;
let busy = false;
let initSent = false;
let interruptWaiter = null;
let stopTask = null;

function init() {
  if (initSent) return;
  initSent = true;
  out({ type: 'system', subtype: 'init', session_id: sessionId, model: resolved(), cwd: process.cwd(), permissionMode: arg('--permission-mode'), mcp_servers: [{ name: 'platform', status: 'connected' }], tools: ['Read', 'Edit', 'Bash'] });
}
function result(isError = false, text = 'ok', subtype = 'success') {
  busy = false;
  out({ type: 'result', subtype, is_error: isError, result: text, session_id: sessionId, duration_ms: 42, num_turns: 1, total_cost_usd: 0.0012 });
}
function say(text) {
  const id = 'msg_' + crypto.randomUUID();
  out({ type: 'stream_event', event: { type: 'message_start', message: { id } }, session_id: sessionId, parent_tool_use_id: null });
  out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, session_id: sessionId, parent_tool_use_id: null });
  const half = Math.ceil(text.length / 2);
  out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(0, half) } }, session_id: sessionId, parent_tool_use_id: null });
  out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(half) } }, session_id: sessionId, parent_tool_use_id: null });
  out({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 }, session_id: sessionId, parent_tool_use_id: null });
  out({ type: 'assistant', message: { id, model: resolved(), role: 'assistant', content: [{ type: 'text', text }] }, session_id: sessionId, parent_tool_use_id: null });
}

function onUser(text) {
  init();
  busy = true;
  if (text === 'crash') { process.stderr.write('boom: simulated crash\n'); process.exit(3); }
  if (text === 'authfail') { out({ type: 'assistant', message: { id: 'm1', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'Invalid API key · Please run /login' }] }, error: 'authentication_failed', is_api_error_message: true, session_id: sessionId, parent_tool_use_id: null }); return result(true, 'Invalid API key · Please run /login'); }
  if (text === 'limit') { out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1791996000, rateLimitType: 'five_hour' } }); return result(true, 'Claude usage limit reached. Your limit will reset at 5pm.'); }
  // The real CLI's order: rejected event, a synthetic error message, then the failed result. "limit soon" lifts after 2 s.
  if (text === 'limit soon' || text === 'limit later') {
    const limit = "You've hit your session limit · resets 11:20pm (Asia/Manila)";
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + (text === 'limit soon' ? 2 : 3600), rateLimitType: 'five_hour' } });
    out({ type: 'assistant', message: { id: 'm4', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: limit }] }, error: 'rate_limit', is_api_error_message: true, session_id: sessionId, parent_tool_use_id: null });
    return result(true, limit);
  }
  if (text === 'slow') { interruptWaiter = () => result(true, 'Interrupted', 'error_during_execution'); return; }
  if (text === 'args') { say(JSON.stringify(args)); return result(); }
  if (text === 'secret') { say('Your key is sk-ant-abcdefghijklmnopqrstuvwxyz0123 and PASSWORD=hunter2'); return result(); }
  // A command started with run_in_background: the turn ends at once, the task keeps running, and when it ends the CLI
  // starts a turn by itself to report on it (same event order as the real CLI). "background long" waits for stop_task.
  if (text === 'background' || text === 'background long') {
    const toolId = 'toolu_' + crypto.randomUUID().slice(0, 8);
    const taskId = 'b' + crypto.randomUUID().slice(0, 8);
    out({ type: 'assistant', message: { id: 'm3', role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'npx playwright test', description: 'Run the spec', run_in_background: true } }] }, session_id: sessionId, parent_tool_use_id: null });
    out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: taskId, task_type: 'local_bash', description: 'Run the spec' }], session_id: sessionId });
    out({ type: 'system', subtype: 'task_started', task_id: taskId, tool_use_id: toolId, description: 'Run the spec', is_backgrounded: true, task_type: 'local_bash', session_id: sessionId });
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: `Command running in background with ID: ${taskId}` }] }, session_id: sessionId });
    say('Started the spec in the background.');
    result();
    const finish = (status) => {
      out({ type: 'system', subtype: 'task_notification', task_id: taskId, tool_use_id: toolId, status, output_file: '', summary: '', session_id: sessionId });
      out({ type: 'system', subtype: 'background_tasks_changed', tasks: [], session_id: sessionId });
      initSent = false; init();
      say(`The spec ${status}.`);
      result();
    };
    if (text === 'background long') stopTask = { id: taskId, finish: () => finish('stopped') };
    else setTimeout(() => finish('completed'), 600);
    return;
  }
  if (text.startsWith('edit ')) {
    const file = text.slice(5);
    const toolId = 'toolu_' + crypto.randomUUID().slice(0, 8);
    const input = { file_path: file, old_string: 'alpha', new_string: 'beta' };
    out({ type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Edit', input }] }, session_id: sessionId, parent_tool_use_id: null });
    pendingPermission = { requestId: 'perm_' + toolId, toolId, input, file };
    out({ type: 'control_request', request_id: pendingPermission.requestId, request: { subtype: 'can_use_tool', tool_name: 'Edit', input, description: `Edit ${file}`, permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Edit' }], behavior: 'allow', destination: 'localSettings' }] } });
    return;
  }
  say(`Echo [${model}]: ${text}`);
  result();
}

function onControlResponse(m) {
  const p = pendingPermission;
  if (!p || m.response.request_id !== p.requestId) return;
  pendingPermission = null;
  const r = m.response.response;
  if (r.behavior === 'allow') {
    const before = fs.readFileSync(p.file, 'utf8');
    fs.writeFileSync(p.file, before.replace('alpha', 'beta'));
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: p.toolId, content: 'The file has been updated.' }] }, session_id: sessionId });
    if (r.updatedPermissions) say(`Permissions updated for ${r.updatedPermissions[0].destination}`);
    say('Edited the file.');
    result();
  } else {
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: p.toolId, content: r.message, is_error: true }] }, tool_result_meta: [{ id: p.toolId, permission_decision: { decision: 'reject', source: 'user_reject' } }], session_id: sessionId });
    say('Understood, I did not edit it.');
    result();
  }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_request') {
    const sub = m.request.subtype;
    const ok = (response = {}) => out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
    const err = (error) => out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error } });
    if (sub === 'initialize') return ok({ models: MODELS, account: { subscriptionType: 'pro' } });
    if (sub === 'set_model') { if (m.request.model === 'forbidden-model') return err('Model forbidden-model is not available for your account'); model = m.request.model; return ok(); }
    if (sub === 'set_permission_mode') return ok();
    if (sub === 'stop_task') {
      if (!stopTask || stopTask.id !== m.request.task_id) return err(`No running task ${m.request.task_id}`);
      const s = stopTask; stopTask = null; ok(); return s.finish();
    }
    if (sub === 'interrupt') { ok(); if (interruptWaiter) { const w = interruptWaiter; interruptWaiter = null; w(); } return; }
    return err('unsupported');
  }
  if (m.type === 'control_response') return onControlResponse(m);
  if (m.type === 'user') {
    const c = m.message.content;
    onUser(typeof c === 'string' ? c : c.map((x) => x.text).join(''));
  }
}).on('close', () => process.exit(0));
