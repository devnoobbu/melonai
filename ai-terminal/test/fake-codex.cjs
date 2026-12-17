#!/usr/bin/env node
// Stand-in for the Codex CLI in tests: "codex app-server" JSON-RPC over stdio (initialize, model/list, thread/start|resume,
// turn/start, turn/interrupt, streamed agent messages, command / file-change approvals), plus --version and login status.
const crypto = require('node:crypto');
const readline = require('node:readline');

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 8.8.8'); process.exit(0); }
if (args[0] === 'login' && args[1] === 'status') {
  if (process.env.FAKE_CODEX_AUTH === 'out') { console.error('Not logged in'); process.exit(1); }
  console.error('Logged in using ChatGPT'); process.exit(0);
}
if (args[0] === 'login') { console.log('Starting local login server on http://localhost:1455.\nIf your browser did not open, navigate to this URL to authenticate: https://auth.openai.com/oauth/authorize?fake=1'); setTimeout(() => process.exit(0), 300); return; }
if (args[0] !== 'app-server') { console.error('unsupported by the fake'); process.exit(2); }

// -c key=value overrides
const overrides = {};
for (let i = 1; i < args.length; i++) if (args[i] === '-c') { const kv = args[++i]; const eq = kv.indexOf('='); overrides[kv.slice(0, eq)] = kv.slice(eq + 1); }
const str = (k) => { try { return JSON.parse(overrides[k]); } catch { return overrides[k]; } };

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let threadId = null, threadModel = 'gpt-a', resumed = false, initialized = false;
let turn = null; // { id, done }
let serverReq = 1000;
const waiting = new Map(); // server request id -> callback

function startTurn(id, text, model) {
  turn = { id, done: false };
  out({ method: 'turn/started', params: { threadId, turn: { id, status: 'inProgress', items: [] } } });
  const m = model || threadModel;
  const finish = (status = 'completed', error = null) => { if (turn?.id !== id || turn.done) return; turn.done = true; out({ method: 'turn/completed', params: { threadId, turn: { id, status, items: [], error } } }); };
  const say = (t) => {
    const itemId = 'msg_' + crypto.randomUUID().slice(0, 8);
    out({ method: 'item/started', params: { threadId, turnId: id, item: { type: 'agentMessage', id: itemId, text: '' } } });
    const half = Math.ceil(t.length / 2);
    out({ method: 'item/agentMessage/delta', params: { threadId, turnId: id, itemId, delta: t.slice(0, half) } });
    out({ method: 'item/agentMessage/delta', params: { threadId, turnId: id, itemId, delta: t.slice(half) } });
    out({ method: 'item/completed', params: { threadId, turnId: id, item: { type: 'agentMessage', id: itemId, text: t } } });
  };
  const ask = (method, params, cb) => { const rid = serverReq++; waiting.set(rid, cb); out({ id: rid, method, params: { threadId, turnId: id, ...params } }); };

  if (/^run cmd/.test(text)) {
    const itemId = 'cmd_1';
    ask('item/commandExecution/requestApproval', { itemId, command: 'npm test', cwd: process.cwd(), reason: 'runs the tests' }, (r) => {
      const ok = r.decision === 'accept' || r.decision === 'acceptForSession';
      out({ method: 'item/started', params: { item: { type: 'commandExecution', id: itemId, command: 'npm test', cwd: process.cwd(), status: 'inProgress' } } });
      out({ method: 'item/completed', params: { item: { type: 'commandExecution', id: itemId, command: 'npm test', cwd: process.cwd(), status: ok ? 'completed' : 'declined', aggregatedOutput: ok ? 'all tests passed' : '', exitCode: ok ? 0 : null } } });
      say(ok ? `ran it (${r.decision})` : 'not run');
      finish();
    });
    return;
  }
  if (/^edit file/.test(text)) {
    out({ method: 'turn/plan/updated', params: { turnId: id, plan: [{ step: 'Write x.txt', status: 'inProgress' }] } });
    const changes = [{ path: 'x.txt', kind: { type: 'add' }, diff: '+hello' }];
    out({ method: 'item/started', params: { item: { type: 'fileChange', id: 'fc_1', changes, status: 'inProgress' } } });
    ask('item/fileChange/requestApproval', { itemId: 'fc_1', reason: 'creates x.txt' }, (r) => {
      out({ method: 'item/completed', params: { item: { type: 'fileChange', id: 'fc_1', changes, status: r.decision === 'decline' ? 'declined' : 'completed' } } });
      say('file done');
      finish();
    });
    return;
  }
  if (/^slow/.test(text)) { say('working slowly'); return; } // ends on turn/interrupt
  if (/^fail/.test(text)) {
    out({ method: 'error', params: { error: { message: 'You have hit your usage limit. Try again later.' }, willRetry: false } });
    finish('failed', { message: 'You have hit your usage limit. Try again later.' });
    return;
  }
  if (/^show policy/.test(text)) {
    const dev = String(str('developer_instructions') || '');
    say(`approval=${str('approval_policy')} sandbox=${str('sandbox_mode')} codexNotes=${dev.includes('You are OpenAI Codex')} mcp=${!!overrides['mcp_servers.platform.command']} viewer=${text.includes('<dashboard-context>')}`);
    finish();
    return;
  }
  if (/^which thread/.test(text)) { say(`thread=${threadId} resumed=${resumed}`); finish(); return; }
  out({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1900000000 } } } });
  say(`Echo [${m}]: ${text.split('\n')[0]}`);
  finish();
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = msg;
  if (method === undefined && waiting.has(id)) { const cb = waiting.get(id); waiting.delete(id); cb(msg.result || {}); return; }
  if (method === 'initialized') { initialized = true; return; }
  const reply = (result) => out({ id, result });
  const fail = (message) => out({ id, error: { code: -32600, message } });
  if (method === 'initialize') return reply({ userAgent: 'fake-codex/8.8.8' });
  if (!initialized) return fail('Not initialized');
  if (method === 'account/rateLimits/read') return reply({ rateLimits: { primary: { usedPercent: 7, windowDurationMins: 300, resetsAt: 1900000000 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1900500000 }, planType: 'plus' } });
  if (method === 'model/list') return reply({ data: [{ id: 'gpt-a', model: 'gpt-a', displayName: 'GPT A', description: 'Fake default', isDefault: true }, { id: 'gpt-b', model: 'gpt-b', displayName: 'GPT B', description: 'Fake B' }, { id: 'gpt-hidden', model: 'gpt-hidden', hidden: true }], nextCursor: null });
  if (method === 'thread/start') { threadId = 'thr_' + crypto.randomUUID().slice(0, 8); if (params.model) threadModel = params.model; out({ method: 'thread/started', params: { thread: { id: threadId } } }); return reply({ thread: { id: threadId, model: threadModel } }); }
  if (method === 'thread/resume') {
    if (params.threadId === 'missing-thread') return fail('thread not found: missing-thread');
    threadId = params.threadId; resumed = true; if (params.model) threadModel = params.model;
    return reply({ thread: { id: threadId, model: threadModel } });
  }
  if (method === 'turn/start') {
    if (params.threadId !== threadId) return fail('unknown thread');
    const text = (params.input || []).map((i) => i.text).join('');
    const turnId = 'turn_' + crypto.randomUUID().slice(0, 8);
    setTimeout(() => startTurn(turnId, text, params.model), 20);
    return reply({ turn: { id: turnId, status: 'inProgress', items: [], error: null } });
  }
  if (method === 'turn/interrupt') {
    reply({});
    if (turn && !turn.done) { turn.done = true; out({ method: 'turn/completed', params: { threadId, turn: { id: turn.id, status: 'interrupted', items: [], error: null } } }); }
    return;
  }
  fail(`unknown method ${method}`);
});
