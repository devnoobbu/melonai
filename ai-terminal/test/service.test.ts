import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { ChildProcess } from 'node:child_process';
import { ROOT, makeEnv, startService, killTree, request, login, api, events, waitUntil, cleanup, TestEnv } from './helpers';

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

const newConv = (b: object = {}) => api(t, 'POST', '/conversations', { mode: 'dev', permissionMode: 'default', ...b });
const turnDone = (convId: string, after = 0) => ev.waitFor((e) => e.seq > after && e.type === 'conv.status' && e.convId === convId && e.status === 'idle' && ev.list.some((x) => x.seq > after && x.type === 'item.add' && x.convId === convId && x.item.kind === 'result'), 20000, 'turn end');
const items = async (id: string) => (await api(t, 'GET', `/conversations/${id}`)).items as any[];

test('security: loopback Host, allowed Origin and token are required', async () => {
  assert.equal((await request(t, 'GET', '/handshake', undefined, { origin: 'https://evil.example', noAuth: true })).status, 403);
  assert.equal((await request(t, 'GET', '/handshake', undefined, { origin: null, noAuth: true })).status, 403, 'no origin -> no token');
  assert.equal((await request(t, 'GET', '/state', undefined, { host: `evil.example:${t.port}` })).status, 403, 'DNS rebinding host');
  assert.equal((await request(t, 'GET', '/state', undefined, { token: 'wrong' })).status, 401);
  assert.equal((await request(t, 'POST', '/internal/restart', { service: 'qa-backend' })).status, 403, 'internal endpoints refuse browsers');
  assert.equal((await request(t, 'GET', '/state')).status, 200);
});

test('setup status reports the CLI, its login and the service', async () => {
  const s = await api(t, 'GET', '/setup/status?force=1');
  assert.equal(s.cli.installed, true);
  assert.equal(s.cli.version, '9.9.9');
  assert.equal(s.cli.auth.loggedIn, true);
  assert.equal(s.service.running, true);
  const m = await api(t, 'GET', '/models');
  assert.deepEqual(m.models.map((x: any) => x.value), ['default', 'sonnet']);
});

test('logout needs confirmation and runs the official claude auth logout', async () => {
  assert.equal((await request(t, 'POST', '/setup/logout', {})).status, 400, 'no confirm -> refused');
  const op = await api(t, 'POST', '/setup/logout', { confirm: true });
  assert.equal(op.kind, 'logout');
  await waitUntil(async () => (await api(t, 'GET', '/state')).ops.find((o: any) => o.id === op.id)?.status === 'done', 10000, 'logout op done');
  const plans = await api(t, 'GET', '/setup/plans');
  assert.equal(plans.logout.display, 'claude auth logout');
});

test('message is sent to the CLI and the answer streams back', async () => {
  const c = await newConv({ model: 'sonnet' });
  const mark = ev.list.at(-1)?.seq ?? 0;
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'hello' });
  await ev.waitFor((e) => e.seq > mark && e.type === 'item.delta' && e.convId === c.id, 10000, 'streamed delta');
  await turnDone(c.id, mark);
  const its = await items(c.id);
  const answer = its.find((i) => i.kind === 'assistant');
  assert.equal(answer.text, 'Echo [sonnet]: hello');
  assert.equal(answer.streaming, false);
  assert.ok(its.some((i) => i.kind === 'result' && i.ok));
  const full = await api(t, 'GET', `/conversations/${c.id}`);
  assert.ok(full.sessionId, 'Claude session id is stored for --resume');
  assert.equal(full.resolvedModel, 'fake-sonnet');
  assert.equal(full.title, 'hello');
  // paged reads (the chat opens with the newest items and loads older ones by cursor)
  assert.equal(full.olderCount, 0);
  const last = await api(t, 'GET', `/conversations/${c.id}?limit=1`);
  assert.deepEqual(last.items.map((i: any) => i.id), [its.at(-1).id]);
  assert.equal(last.olderCount, its.length - 1);
  assert.equal(last.title, 'hello', 'a page still carries the conversation details');
  const prev = await api(t, 'GET', `/conversations/${c.id}?limit=2&before=${encodeURIComponent(its.at(-1).id)}`);
  assert.deepEqual(prev.items.map((i: any) => i.id), its.slice(-3, -1).map((i) => i.id));
});

test('conversation history persists on disk with timestamps, model and mode', async () => {
  const c = await newConv({ mode: 'qa', model: 'default' });
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'persist me' });
  await turnDone(c.id);
  await new Promise((r) => setTimeout(r, 700)); // debounced write
  const file = JSON.parse(fs.readFileSync(path.join(t.dir, 'conversations', `${c.id}.json`), 'utf8'));
  assert.equal(file.mode, 'qa');
  assert.equal(file.model, 'default');
  assert.ok(file.sessionId);
  assert.ok(file.items.every((i: any) => typeof i.at === 'string'));
  assert.ok(file.items.some((i: any) => i.kind === 'user' && i.text === 'persist me'));
  const list = await api(t, 'GET', '/conversations');
  assert.ok(list.some((x: any) => x.id === c.id));
  await api(t, 'PATCH', `/conversations/${c.id}`, { title: 'Renamed chat' });
  assert.equal((await api(t, 'GET', `/conversations/${c.id}`)).title, 'Renamed chat');
  await api(t, 'DELETE', `/conversations/${c.id}`);
  assert.ok(!fs.existsSync(path.join(t.dir, 'conversations', `${c.id}.json`)));
});

test('model switch goes through the CLI (set_model) and real errors are shown', async () => {
  const c = await newConv({ model: 'default' });
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'one' });
  await turnDone(c.id);
  await api(t, 'PATCH', `/conversations/${c.id}`, { model: 'sonnet' });
  const mark = ev.list.at(-1)!.seq;
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'two' });
  await turnDone(c.id, mark);
  assert.ok((await items(c.id)).some((i) => i.kind === 'assistant' && i.text === 'Echo [sonnet]: two'), 'the running CLI switched model');
  const bad = await request(t, 'PATCH', `/conversations/${c.id}`, { model: 'forbidden-model' });
  assert.equal(bad.status, 500);
  assert.match(bad.body.error, /not available for your account/);
});

test('permission request: approve applies the change, reject leaves the file alone', async () => {
  const file = path.join(t.dir, 'target.txt');
  fs.writeFileSync(file, 'alpha');
  const c = await newConv();
  let mark = ev.list.at(-1)?.seq ?? 0;
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: `edit ${file}` });
  const perm = await ev.waitFor((e) => e.seq > mark && e.type === 'item.add' && e.convId === c.id && e.item.kind === 'permission', 10000, 'permission request');
  await ev.waitFor((e) => e.type === 'conv.status' && e.convId === c.id && e.status === 'waiting', 5000, 'waiting status');
  assert.equal(fs.readFileSync(file, 'utf8'), 'alpha', 'nothing happens before approval');
  await api(t, 'POST', `/conversations/${c.id}/permissions/${encodeURIComponent(perm.item.requestId)}`, { decision: 'allow' });
  await turnDone(c.id, mark);
  assert.equal(fs.readFileSync(file, 'utf8'), 'beta');
  const its = await items(c.id);
  assert.equal(its.find((i) => i.kind === 'permission').status, 'approved');
  assert.equal(its.find((i) => i.kind === 'tool' && i.name === 'Edit').status, 'done');
  const conv = await api(t, 'GET', `/conversations/${c.id}`);
  assert.equal(conv.changedFiles.length, 1, 'code change shows in the changed-files summary');

  fs.writeFileSync(file, 'alpha');
  mark = ev.list.at(-1)!.seq;
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: `edit ${file}` });
  const perm2 = await ev.waitFor((e) => e.seq > mark && e.type === 'item.add' && e.convId === c.id && e.item.kind === 'permission', 10000, 'second permission');
  await api(t, 'POST', `/conversations/${c.id}/permissions/${encodeURIComponent(perm2.item.requestId)}`, { decision: 'deny', message: 'not now' });
  await turnDone(c.id, mark);
  assert.equal(fs.readFileSync(file, 'utf8'), 'alpha');
  const its2 = await items(c.id);
  assert.equal(its2.filter((i) => i.kind === 'permission').at(-1).status, 'rejected');
  assert.equal(its2.filter((i) => i.kind === 'tool').at(-1).status, 'denied');
  const again = await request(t, 'POST', `/conversations/${c.id}/permissions/${encodeURIComponent(perm2.item.requestId)}`, { decision: 'allow' });
  assert.equal(again.status, 409, 'an answered request cannot be answered twice');
});

test('"always allow" is limited to the session (no settings file written)', async () => {
  const file = path.join(t.dir, 'target2.txt');
  fs.writeFileSync(file, 'alpha');
  const c = await newConv();
  const mark = ev.list.at(-1)!.seq;
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: `edit ${file}` });
  const perm = await ev.waitFor((e) => e.seq > mark && e.type === 'item.add' && e.convId === c.id && e.item.kind === 'permission', 10000, 'permission');
  assert.equal(perm.item.canAlways, true);
  await api(t, 'POST', `/conversations/${c.id}/permissions/${encodeURIComponent(perm.item.requestId)}`, { decision: 'allowAlways' });
  await turnDone(c.id, mark);
  assert.ok((await items(c.id)).some((i) => i.kind === 'assistant' && i.text === 'Permissions updated for session'));
});

test('stop interrupts a running turn without killing the conversation', async () => {
  const c = await newConv();
  const mark = ev.list.at(-1)!.seq;
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'slow' });
  await ev.waitFor((e) => e.seq > mark && e.type === 'conv.status' && e.convId === c.id && e.status === 'running', 5000, 'running');
  const busy = await request(t, 'POST', `/conversations/${c.id}/messages`, { text: 'again' });
  assert.equal(busy.status, 409, 'no second turn while one is running');
  await api(t, 'POST', `/conversations/${c.id}/stop`, {});
  await turnDone(c.id, mark);
  const st = await api(t, 'GET', `/conversations/${c.id}`);
  assert.equal(st.session.status, 'idle');
  assert.ok(st.session.pid, 'the CLI process is still alive for the next message');
});

test('CLI crash: actionable error notice with Retry, no false success', async () => {
  const c = await newConv();
  const mark = ev.list.at(-1)!.seq;
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'crash' });
  const n = await ev.waitFor((e) => e.seq > mark && e.type === 'item.add' && e.convId === c.id && e.item.kind === 'notice', 10000, 'crash notice');
  assert.equal(n.item.level, 'error');
  assert.match(n.item.title, /stopped unexpectedly/);
  assert.match(n.item.body, /boom: simulated crash/);
  assert.ok(n.item.actions.some((a: any) => a.action === 'retry'));
  assert.ok(!(await items(c.id)).some((i) => i.kind === 'result' && i.ok));
});

test('authentication failure and usage limit become clear notices', async () => {
  const c = await newConv();
  let mark = ev.list.at(-1)!.seq;
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'authfail' });
  const a = await ev.waitFor((e) => e.seq > mark && e.type === 'item.add' && e.convId === c.id && e.item.kind === 'notice', 10000, 'auth notice');
  assert.equal(a.item.level, 'manual');
  assert.match(a.item.title, /authentication required/i);
  assert.ok(a.item.actions.some((x: any) => x.action === 'open-settings'));
  await turnDone(c.id, mark);
  mark = ev.list.at(-1)!.seq;
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'limit' });
  const l = await ev.waitFor((e) => e.seq > mark && e.type === 'item.add' && e.convId === c.id && e.item.kind === 'notice', 10000, 'limit notice');
  assert.match(l.item.title, /usage limit/i);
  assert.ok(ev.list.some((e) => e.type === 'conv.ratelimit' && e.info?.status === 'rejected'));
});

test('secrets in Claude output are masked before they are stored', async () => {
  const c = await newConv();
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'secret' });
  await turnDone(c.id);
  const text = (await items(c.id)).find((i) => i.kind === 'assistant').text;
  assert.ok(!text.includes('sk-ant-abcdefghij'));
  assert.ok(text.includes('[redacted'));
});

test('reconnecting browser gets missed events replayed; stale boot id forces a resync', async () => {
  const seqNow = ev.list.at(-1)!.seq;
  const replay = events(t, seqNow - 3, (await api(t, 'GET', '/state')).bootId);
  await replay.ready;
  await waitUntil(() => replay.list.length >= 3, 5000, 'replayed events');
  assert.equal(replay.list[0].seq, seqNow - 2);
  replay.close();
  const stale = events(t, seqNow, 'old-boot-id');
  await stale.ready;
  await stale.waitFor((e) => e.type === 'resync', 5000, 'resync');
  stale.close();
});

test('missing CLI: sending a message gives an actionable error, the service keeps running', async () => {
  await api(t, 'PUT', '/config', { cliPath: path.join(t.dir, 'missing', 'claude.exe') });
  const c = await newConv();
  const r = await request(t, 'POST', `/conversations/${c.id}/messages`, { text: 'hello' });
  assert.equal(r.status, 412);
  assert.match(r.body.error, /not installed/);
  const s = await api(t, 'GET', '/setup/status?force=1');
  assert.equal(s.cli.installed, false);
  assert.equal((await request(t, 'GET', '/health', undefined, { noAuth: true })).status, 200);
  await api(t, 'PUT', '/config', { cliPath: '' });
});

test('file explorer stays inside the project', async () => {
  const root = await api(t, 'GET', '/files?path=');
  assert.ok(root.some((e: any) => e.name === 'package.json'));
  assert.equal((await request(t, 'GET', `/files?path=${encodeURIComponent('../..')}`)).status, 400);
  const pkg = await api(t, 'GET', '/file?path=package.json');
  assert.match(pkg.content, /"name"/);
  const project = await api(t, 'GET', '/project');
  assert.equal(project.name, path.basename(ROOT));
  assert.ok(Array.isArray(project.recent));
});

test('service restart: conversations survive; an unknown session is reported honestly and a fresh one starts', async () => {
  const c = await newConv();
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'before restart' });
  await turnDone(c.id);
  ev.close();
  killTree(svc);
  await new Promise((r) => setTimeout(r, 800));
  const file = path.join(t.dir, 'conversations', `${c.id}.json`);
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(j.items.some((i: any) => i.text === 'Echo [default]: before restart'), 'history was on disk before the kill');
  j.sessionId = 'missing-session';
  fs.writeFileSync(file, JSON.stringify(j));
  svc = await startService(t);
  await login(t);
  ev = events(t);
  await ev.ready;
  const back = await api(t, 'GET', `/conversations/${c.id}`);
  assert.equal(back.items.filter((i: any) => i.kind === 'user').length, 1, 'history reloaded');
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'after restart' });
  const warn = await ev.waitFor((e) => e.type === 'item.add' && e.convId === c.id && e.item.kind === 'notice', 15000, 'resume warning');
  assert.match(warn.item.title, /could not be resumed/);
  assert.match(warn.item.body, /does not remember them/);
  await ev.waitFor((e) => e.type === 'item.add' && e.convId === c.id && e.item.kind === 'result', 15000, 'fresh turn');
  const after = await api(t, 'GET', `/conversations/${c.id}`);
  assert.notEqual(after.sessionId, 'missing-session');
  assert.ok(after.items.some((i: any) => i.text === 'Echo [default]: after restart'));
});

test('the dashboard address the user is on reaches Claude, but is not shown as part of their message', async () => {
  const c = await newConv();
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'where am I', viewer: `http://localhost:${t.qaPort}` });
  await turnDone(c.id);
  const its = await items(c.id);
  assert.equal(its.find((i) => i.kind === 'user').text, 'where am I');
  const echo = its.find((i) => i.kind === 'assistant').text;
  assert.ok(echo.includes(`<dashboard-context>The user is looking at the dashboard at http://localhost:${t.qaPort}`));
  assert.match(echo, /BUILT copy/);
  const evil = await newConv();
  await api(t, 'POST', `/conversations/${evil.id}/messages`, { text: 'x', viewer: 'https://evil.example' });
  await turnDone(evil.id);
  assert.ok(!(await items(evil.id)).find((i) => i.kind === 'assistant').text.includes('dashboard-context'), 'non-local addresses are ignored');
});

test('auto permission mode is accepted and passed to the CLI', async () => {
  const c = await newConv({ permissionMode: 'auto' });
  assert.equal(c.permissionMode, 'auto');
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'hi' });
  await turnDone(c.id);
  const raw = await api(t, 'GET', `/conversations/${c.id}/raw`);
  assert.ok(raw.lines.some((l: string) => l.includes('"permissionMode":"auto"')), 'the CLI started in auto mode');
  const m = await api(t, 'PATCH', `/conversations/${c.id}`, { permissionMode: 'acceptEdits' });
  assert.equal(m.permissionMode, 'acceptEdits');
  const bad = await api(t, 'PATCH', `/conversations/${c.id}`, { permissionMode: 'bypassPermissions' });
  assert.equal(bad.permissionMode, 'acceptEdits', 'bypassPermissions is never accepted');
});

test('background work: the chat says "background" until it ends, then the CLI reports and it is Ready', async () => {
  const c = await newConv();
  const mark = ev.list.at(-1)?.seq ?? 0;
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'background' });
  await ev.waitFor((e) => e.seq > mark && e.type === 'conv.status' && e.convId === c.id && e.status === 'background', 10000, 'background status');
  const mid = await api(t, 'GET', `/conversations/${c.id}`);
  assert.equal(mid.session.status, 'background');
  assert.equal(mid.session.tasks.length, 1);
  assert.equal(mid.session.tasks[0].description, 'Run the spec');
  assert.equal(mid.items.find((i: any) => i.kind === 'tool').background, 'running');
  assert.equal(mid.items.find((i: any) => i.kind === 'result').background, 1, 'the turn end says work is left running');
  await waitUntil(async () => (await items(c.id)).some((i) => i.kind === 'assistant' && i.text === 'The spec completed.'), 10000);
  await ev.waitFor((e) => e.seq > mark && e.type === 'conv.status' && e.convId === c.id && e.status === 'idle', 10000, 'ready');
  const its = await items(c.id);
  assert.ok(its.some((i) => i.kind === 'notice' && i.title === 'Background work finished'));
  assert.equal(its.find((i) => i.kind === 'tool').background, 'completed');
  assert.equal((await api(t, 'GET', `/conversations/${c.id}`)).session.tasks.length, 0);
});

test('background work can be stopped from the chat', async () => {
  const c = await newConv();
  const mark = ev.list.at(-1)?.seq ?? 0;
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'background long' });
  await ev.waitFor((e) => e.seq > mark && e.type === 'conv.status' && e.convId === c.id && e.status === 'background', 10000, 'background status');
  const r = await api(t, 'POST', `/conversations/${c.id}/stop`, {});
  assert.equal(r.stopped, true);
  await waitUntil(async () => (await items(c.id)).some((i) => i.kind === 'assistant' && i.text === 'The spec stopped.'), 10000);
  const its = await items(c.id);
  assert.ok(its.some((i) => i.kind === 'notice' && i.title === 'Background work ended with problems'));
  assert.equal(its.find((i) => i.kind === 'tool').background, 'stopped');
});

test('project knowledge: upload, text copy for office files, listed (not loaded) in the prompt, delete', async () => {
  const JSZip = (await import('jszip')).default;
  const XLSX = await import('xlsx');
  const tok = (await login(t)).token;
  const upload = (name: string, data: Buffer, description = '') => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: t.port, method: 'POST', path: `/context/docs?name=${encodeURIComponent(name)}&description=${encodeURIComponent(description)}`,
      headers: { host: `127.0.0.1:${t.port}`, origin: t.origin, 'x-ai-token': tok, 'content-type': 'application/octet-stream' } }, (res) => {
      let s = ''; res.on('data', (d) => (s += d)); res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(s) }));
    });
    r.on('error', reject); r.end(data);
  });

  const md = await upload('BRD notes.md', Buffer.from('# Approved BRD\nCustomer names are required.'), 'Approved BRD v2');
  assert.equal(md.status, 200);
  assert.equal(md.body.text, null, 'markdown is read directly');
  const docx = new JSZip();
  docx.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>Company &amp; shares</w:t></w:r></w:p><w:p><w:r><w:t>Second line</w:t></w:r></w:p></w:body></w:document>');
  const d = await upload('../../spec.docx', await docx.generateAsync({ type: 'nodebuffer' }));
  assert.equal(d.status, 200);
  assert.equal(d.body.name, 'spec.docx', 'folders in the name are dropped');
  assert.match((await api(t, 'GET', `/context/docs/${d.body.id}/text`)).content, /Company & shares\s+Second line/);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Field', 'Rule'], ['Name', 'Required']]), 'Rules');
  const x = await upload('rules.xlsx', XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  assert.match((await api(t, 'GET', `/context/docs/${x.body.id}/text`)).content, /## Sheet: Rules[\s\S]*Name,Required/);
  assert.equal((await upload('tool.exe', Buffer.from('MZ'))).status, 415);
  assert.equal((await upload('BRD notes.md', Buffer.from('again'))).body.name, 'BRD notes (2).md', 'same name does not overwrite');

  await api(t, 'PATCH', `/context/docs/${x.body.id}`, { description: 'Validation rules' });
  const list = (await api(t, 'GET', '/context/docs')).docs;
  assert.equal(list.length, 4);
  assert.equal(list.find((e: any) => e.id === x.body.id).description, 'Validation rules');

  // The prompt names the documents and says not to read them by default; their content is not in it.
  const c = await newConv();
  await api(t, 'POST', `/conversations/${c.id}/messages`, { text: 'hi' });
  await turnDone(c.id);
  const prompt = fs.readFileSync(path.join(t.dir, 'runtime', `prompt-${c.id}.md`), 'utf8');
  assert.match(prompt, /Do NOT read these documents by default/);
  assert.match(prompt, /BRD notes\.md — Approved BRD v2/);
  assert.match(prompt, /text copy \(read this one\): .*spec\.docx\.md/);
  assert.ok(!prompt.includes('Customer names are required'));

  await api(t, 'DELETE', `/context/docs/${d.body.id}`);
  assert.equal((await api(t, 'GET', '/context/docs')).docs.length, 3);
  assert.ok(!fs.existsSync(path.join(t.dir, 'context', 'files', 'spec.docx')));
  assert.ok(!fs.existsSync(path.join(t.dir, 'context', 'text', 'spec.docx.md')));
});

test('automatic run: tool-less CLI, kept in the history as read-only, answer and closing note', async () => {
  const run = await api(t, 'POST', '/auto-runs', { kind: 'rtm-wording', label: 'RTM', title: 'RTM wording', system: 'Answer with JSON only.', prompt: 'args' });
  const s = await waitUntil(async () => { const r = await api(t, 'GET', `/auto-runs/${run.id}`); return r.done ? r : null; }, 15000, 'auto run done');
  assert.equal(s.ok, true);
  const args = JSON.parse(s.text) as string[];
  assert.equal(args[args.indexOf('--tools') + 1], '', 'no tools');
  assert.ok(args.includes('--strict-mcp-config') && !args.includes('--mcp-config'), 'no MCP servers');
  assert.equal(args[args.indexOf('--system-prompt') + 1], 'Answer with JSON only.');
  assert.ok(!args.includes('--permission-prompt-tool') && !args.includes('--append-system-prompt'));

  const meta = (await api(t, 'GET', '/conversations')).find((c: any) => c.id === run.id);
  assert.deepEqual(meta.auto, { kind: 'rtm-wording', label: 'RTM' }, 'history knows it is automatic; the system prompt stays out of the list');
  assert.equal(meta.title, 'RTM wording');
  assert.equal((await request(t, 'POST', `/conversations/${run.id}/messages`, { text: 'more' })).status, 409, 'read-only');
  assert.equal((await request(t, 'POST', `/conversations/${run.id}/retry`, {})).status, 409);
  assert.equal((await request(t, 'POST', `/auto-runs/${(await newConv()).id}/note`, { title: 'x' })).status, 400, 'notes only on automatic runs');

  await api(t, 'POST', `/auto-runs/${run.id}/note`, { level: 'success', title: 'Applied to RTM.xlsx', body: '8 requirements worded' });
  const its = await items(run.id);
  assert.deepEqual(its.map((i) => i.kind), ['user', 'assistant', 'result', 'notice']);
  await waitUntil(async () => (await api(t, 'GET', `/conversations/${run.id}`)).session.pid === null || null, 10000, 'CLI closed after the answer');
});
