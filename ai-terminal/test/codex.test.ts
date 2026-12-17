import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { makeEnv, startService, killTree, login, api, request, events, cleanup, TestEnv } from './helpers';

// The Codex engine against fake-codex.cjs (a scripted "codex app-server"): same chat contract as Claude Code.
let t: TestEnv;
let svc: ChildProcess;
let ev: ReturnType<typeof events>;

before(async () => {
  t = await makeEnv();
  svc = await startService(t);
  await login(t);
  ev = events(t);
  await ev.ready;
});
after(() => { ev?.close(); killTree(svc); cleanup(t); });

const newConv = (b: object = {}) => api(t, 'POST', '/conversations', { engine: 'codex', mode: 'dev', permissionMode: 'default', ...b });
const mark = () => ev.list.at(-1)?.seq ?? 0;
const turnDone = (convId: string, after = 0) => ev.waitFor((e) => e.seq > after && e.type === 'conv.status' && e.convId === convId && e.status === 'idle' && ev.list.some((x) => x.seq > after && x.type === 'item.add' && x.convId === convId && x.item.kind === 'result'), 20000, 'turn end');
const items = async (id: string) => (await api(t, 'GET', `/conversations/${id}`)).items as any[];
const lastAnswer = async (id: string) => (await items(id)).filter((i) => i.kind === 'assistant').at(-1)?.text;

test('codex setup status, login method and model list come from the Codex CLI', async () => {
  const s = await api(t, 'GET', '/setup/codex/status?force=1');
  assert.equal(s.cli.installed, true);
  assert.equal(s.cli.version, '8.8.8');
  assert.equal(s.cli.auth.loggedIn, true);
  assert.equal(s.cli.auth.method, 'ChatGPT');
  const m = await api(t, 'GET', '/models?engine=codex');
  assert.deepEqual(m.models.map((x: any) => x.value), ['gpt-a', 'gpt-b'], 'hidden models are left out');
  const plans = await api(t, 'GET', '/setup/codex/plans');
  assert.equal(plans.install.display, 'npm install -g @openai/codex');
});

test('a codex chat streams the answer and stores the thread id', async () => {
  const c = await newConv({ model: 'gpt-b' });
  assert.equal(c.engine, 'codex');
  const m0 = mark();
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'hello' });
  await ev.waitFor((e) => e.seq > m0 && e.type === 'item.delta' && e.convId === c.id, 10000, 'streamed delta');
  await turnDone(c.id, m0);
  const its = await items(c.id);
  const answer = its.find((i) => i.kind === 'assistant');
  assert.equal(answer.text, 'Echo [gpt-b]: hello');
  assert.equal(answer.streaming, false);
  assert.ok(its.some((i) => i.kind === 'result' && i.ok));
  const full = await api(t, 'GET', `/conversations/${c.id}`);
  assert.match(full.sessionId, /^thr_/);
  assert.ok(ev.list.some((e) => e.seq > m0 && e.type === 'conv.ratelimit' && e.engine === 'codex'), 'rate limits are forwarded');
  // The project panel's Codex card: usage windows kept by the service (separate from the Claude plan usage).
  const st = await api(t, 'GET', '/state');
  assert.equal(st.codexUsage.windows.primary.usedPercent, 12, 'latest update wins');
  assert.equal(st.codexUsage.windows.secondary.windowMins, 10080, 'windows missing from an update keep their value');
  assert.equal(st.codexUsage.planType, 'plus');
  assert.ok(!st.usage || !Object.keys(st.usage.windows ?? {}).some((k) => k === 'primary'), 'Claude usage untouched');
});

test('permission mode, Codex instructions, platform tools and viewer context reach the app-server', async () => {
  const c = await newConv();
  const m0 = mark();
  await request(t, 'POST', `/conversations/${c.id}/messages`, { text: 'show policy', viewer: `http://localhost:${t.uiPort}` });
  await turnDone(c.id, m0);
  assert.equal(await lastAnswer(c.id), 'approval=untrusted sandbox=workspace-write codexNotes=true mcp=true viewer=true');
  // A new mode starts a new app-server on the same thread.
  const before = (await api(t, 'GET', `/conversations/${c.id}`)).sessionId;
  await api(t, 'PATCH', `/conversations/${c.id}`, { permissionMode: 'plan' });
  await new Promise((r) => setTimeout(r, 300));
  const m1 = mark();
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'show policy' });
  await turnDone(c.id, m1);
  assert.match(await lastAnswer(c.id), /^approval=on-request sandbox=read-only/);
  const m2 = mark();
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'which thread' });
  await turnDone(c.id, m2);
  assert.equal(await lastAnswer(c.id), `thread=${before} resumed=true`);
});

test('command approval: the card waits for the user and the decision goes back to Codex', async () => {
  const c = await newConv();
  const m0 = mark();
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'run cmd' });
  const perm = await ev.waitFor((e) => e.seq > m0 && e.type === 'item.add' && e.convId === c.id && e.item.kind === 'permission', 10000, 'permission card');
  assert.equal(perm.item.toolName, 'Shell');
  assert.equal(perm.item.input.command, 'npm test');
  await ev.waitFor((e) => e.seq > m0 && e.type === 'conv.status' && e.convId === c.id && e.status === 'waiting', 5000, 'waiting status');
  await api(t, 'POST', `/conversations/${c.id}/permissions/${encodeURIComponent(perm.item.requestId)}`, { decision: 'allowAlways' });
  await turnDone(c.id, m0);
  const its = await items(c.id);
  assert.equal(its.find((i) => i.kind === 'permission').status, 'approved');
  const tool = its.find((i) => i.kind === 'tool' && i.name === 'Shell');
  assert.equal(tool.status, 'done');
  assert.equal(tool.result, 'all tests passed');
  assert.equal(await lastAnswer(c.id), 'ran it (acceptForSession)');
});

test('file changes: approval, plan checklist and the changed-files list', async () => {
  const c = await newConv();
  const m0 = mark();
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'edit file' });
  const perm = await ev.waitFor((e) => e.seq > m0 && e.type === 'item.add' && e.convId === c.id && e.item.kind === 'permission', 10000, 'permission card');
  assert.equal(perm.item.toolName, 'ApplyPatch');
  assert.equal(perm.item.input.changes[0].path, 'x.txt');
  await api(t, 'POST', `/conversations/${c.id}/permissions/${encodeURIComponent(perm.item.requestId)}`, { decision: 'allow' });
  await turnDone(c.id, m0);
  const full = await api(t, 'GET', `/conversations/${c.id}`);
  assert.deepEqual(full.changedFiles.map((f: any) => [f.path, f.action]), [['x.txt', 'created']]);
  assert.ok(full.items.some((i: any) => i.kind === 'tool' && i.name === 'TodoWrite' && i.input.todos[0].status === 'in_progress'));
});

test('stop interrupts the running turn', async () => {
  const c = await newConv();
  const m0 = mark();
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'slow' });
  await ev.waitFor((e) => e.seq > m0 && e.type === 'item.delta' && e.convId === c.id, 10000, 'first words');
  await api(t, 'POST', `/conversations/${c.id}/stop`);
  await turnDone(c.id, m0);
  const its = await items(c.id);
  assert.ok(its.some((i) => i.kind === 'result'), 'the turn ended');
  assert.ok(!its.some((i) => i.kind === 'notice' && i.level === 'error'), 'a stop is not an error');
});

test('usage limit errors become an actionable notice', async () => {
  const c = await newConv();
  const m0 = mark();
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'fail' });
  await turnDone(c.id, m0);
  const its = await items(c.id);
  assert.ok(its.some((i) => i.kind === 'result' && !i.ok));
  assert.ok(its.some((i) => i.kind === 'notice' && i.title === 'Codex usage limit reached'));
});

test('the engine is fixed once a chat has messages; older conversations default to Claude', async () => {
  const empty = await newConv();
  const switched = await api(t, 'PATCH', `/conversations/${empty.id}`, { engine: 'claude' });
  assert.equal(switched.engine, 'claude');
  const c = await newConv();
  const m0 = mark();
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'hello again' });
  await turnDone(c.id, m0);
  const r = await request(t, 'PATCH', `/conversations/${c.id}`, { engine: 'claude' });
  assert.equal(r.status, 409);
  const claude = await api(t, 'POST', '/conversations', { mode: 'dev' });
  assert.equal(claude.engine, 'claude', 'default engine is Claude Code');
});
