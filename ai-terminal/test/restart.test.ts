import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { ChildProcess } from 'node:child_process';
import { makeEnv, startNode, startService, killTree, request, login, api, waitUntil, cleanup, TestEnv, FAKE_QA } from './helpers';

const FAKE_API_ENTRY = path.relative(path.resolve(__dirname, '..', '..'), FAKE_QA);

function qaStatus(port: number): Promise<{ activeRunId: number | null; pid: number } | null> {
  return new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/api/status', timeout: 1500 }, (res) => {
      let s = ''; res.on('data', (d) => (s += d)); res.on('end', () => { try { resolve(JSON.parse(s)); } catch { resolve(null); } });
    }).on('error', () => resolve(null));
  });
}
const internal = (t: TestEnv, body: object) => request(t, 'POST', '/internal/restart', body, { origin: null });
const supStatus = async (t: TestEnv) => {
  const f = JSON.parse(fs.readFileSync(path.join(t.dir, 'runtime', 'supervisor.json'), 'utf8'));
  return new Promise<any>((resolve) => {
    http.get({ host: '127.0.0.1', port: f.port, path: '/status', headers: { 'x-supervisor-token': f.token } }, (res) => {
      let s = ''; res.on('data', (d) => (s += d)); res.on('end', () => resolve(JSON.parse(s)));
    });
  });
};

describe('supervised platform (stand-in QA API + AI Terminal service)', () => {
  let t: TestEnv;
  let sup: ChildProcess & { logs: string[] };
  let convId: string;
  const notices = async () => (await api(t, 'GET', `/conversations/${convId}`)).items.filter((i: any) => i.kind === 'notice');

  before(async () => {
    t = await makeEnv({ AI_SUPERVISOR_SERVICES: 'api,terminal', AI_SUPERVISOR_API_ENTRY: FAKE_API_ENTRY });
    sup = startNode(path.join('ai-terminal', 'supervisor.ts'), t.env);
    await waitUntil(async () => (await request(t, 'GET', '/health', undefined, { noAuth: true })).status === 200, 40000, 'service under supervisor');
    await waitUntil(() => qaStatus(t.qaPort), 20000, 'stand-in QA API');
    await login(t);
    convId = (await api(t, 'POST', '/conversations', { mode: 'dev' })).id;
  });
  after(() => { killTree(sup); cleanup(t); });

  test('runtime snapshot shows which processes are managed', async () => {
    const r = await api(t, 'GET', '/runtime');
    const qa = r.services.find((s: any) => s.name === 'qa-backend');
    assert.equal(qa.up, true);
    assert.equal(qa.managed, true);
    assert.equal(r.services.find((s: any) => s.name === 'ai-terminal').managed, true);
    assert.equal(r.services.find((s: any) => s.name === 'dashboard-ui').managed, false);
    assert.ok(r.supervisor);
  });

  test('Scenario B: safe backend restart happens automatically and is verified', async () => {
    const before = await qaStatus(t.qaPort);
    const r = await internal(t, { service: 'qa-backend', reason: 'server/index.ts changed', conversationId: convId });
    assert.equal(r.status, 200);
    assert.equal(r.body.outcome, 'restarted', JSON.stringify(r.body));
    const after = await qaStatus(t.qaPort);
    assert.ok(after && before && after.pid !== before.pid, 'a new API process answers');
    const n = (await notices()).at(-1);
    assert.equal(n.level, 'success');
    assert.match(n.title, /Restart Completed/);
  });

  test('Scenario C: an active automation run requires approval; nothing restarts until approved', async () => {
    fs.writeFileSync(t.env.FAKE_QA_STATE!, JSON.stringify({ activeRunId: 7 }));
    const before = await qaStatus(t.qaPort);
    const r = await internal(t, { service: 'qa-backend', reason: 'backend change', conversationId: convId });
    assert.equal(r.body.outcome, 'approval-requested');
    assert.match(r.body.message, /Do not retry/);
    let n = (await notices()).at(-1);
    assert.equal(n.level, 'approval');
    assert.match(n.body, /Automation run #7 is in progress/);
    assert.deepEqual(n.actions.map((a: any) => a.label), ['Restart Now', 'Restart Later', 'Cancel']);
    assert.equal((await qaStatus(t.qaPort))!.pid, before!.pid, 'not restarted without approval');

    await api(t, 'POST', `/conversations/${convId}/notices/${n.id}`, { action: 'later' });
    n = (await notices()).find((x: any) => x.id === n.id);
    assert.match(n.resolved, /Postponed/);
    assert.equal((await qaStatus(t.qaPort))!.pid, before!.pid);

    await internal(t, { service: 'qa-backend', reason: 'backend change', conversationId: convId });
    const n2 = (await notices()).at(-1);
    const res = await api(t, 'POST', `/conversations/${convId}/notices/${n2.id}`, { action: 'restart', args: { service: 'qa-backend' } });
    assert.equal(res.outcome, 'restarted');
    assert.notEqual((await qaStatus(t.qaPort))!.pid, before!.pid, 'restarted after the user approved');
    fs.writeFileSync(t.env.FAKE_QA_STATE!, JSON.stringify({ activeRunId: null }));
  });

  test('Scenario C: automatic restarts turned off in Settings also ask first', async () => {
    await api(t, 'PUT', '/config', { autoRestart: false });
    const r = await internal(t, { service: 'qa-backend', reason: 'x', conversationId: convId });
    assert.equal(r.body.outcome, 'approval-requested');
    assert.match((await notices()).at(-1).body, /turned off in Settings/);
    await api(t, 'PUT', '/config', { autoRestart: true });
  });

  test('Scenario D: an unmanaged service gets exact manual steps from package.json', async () => {
    const r = await internal(t, { service: 'dashboard-ui', reason: 'vite.config.ts', conversationId: convId });
    assert.equal(r.body.outcome, 'manual');
    const n = (await notices()).at(-1);
    assert.equal(n.level, 'manual');
    assert.equal(n.title, 'User Action Required');
    assert.match(n.body, /not managed by the restart controller/);
    assert.ok(n.commands.some((c: string) => /^npm (run|--prefix)/.test(c)), JSON.stringify(n.commands));
    assert.ok(n.steps.length >= 2);
  });

  test('restart loops are refused (bounded requested restarts)', async () => {
    // B + C already restarted the API twice; two more are allowed in the 5-minute window, the next is refused.
    assert.equal((await internal(t, { service: 'qa-backend', reason: '3', conversationId: convId })).body.outcome, 'restarted');
    assert.equal((await internal(t, { service: 'qa-backend', reason: '4', conversationId: convId })).body.outcome, 'restarted');
    const r = await internal(t, { service: 'qa-backend', reason: '5', conversationId: convId });
    assert.equal(r.body.outcome, 'failed');
    assert.match(r.body.message, /refusing to restart it again/);
  });

  test('an AI Terminal restart not requested by a conversation still needs approval', async () => {
    const r = await internal(t, { service: 'ai-terminal', reason: 'ai-terminal/session.ts changed' });
    assert.equal(r.body.outcome, 'approval-requested', JSON.stringify(r.body));
    assert.match(r.body.message, /ends any Claude turn in progress/);
  });

  test('a conversation restarting the AI Terminal for its own task needs no approval and continues by itself', async () => {
    const oldBoot = (await request(t, 'GET', '/health', undefined, { noAuth: true })).body.bootId;
    const supPid = (await supStatus(t)).pid;
    const before = (await notices()).length;
    // The service may go down before it finishes answering; either way no approval card may appear.
    const r = await internal(t, { service: 'ai-terminal', reason: 'ai-terminal/session.ts changed', conversationId: convId }).catch(() => null);
    if (r) assert.equal(r.body.outcome, 'restarted', JSON.stringify(r.body));
    const newBoot = await waitUntil(async () => {
      const h = await request(t, 'GET', '/health', undefined, { noAuth: true }).catch(() => null);
      return h?.status === 200 && h.body.bootId !== oldBoot ? h.body.bootId : null;
    }, 40000, 'service back with a new boot id');
    assert.ok(newBoot);
    assert.equal((await request(t, 'GET', '/state')).status, 401, 'old token is invalid after the restart');
    await login(t);
    const conv = await api(t, 'GET', `/conversations/${convId}`);
    const fresh = conv.items.filter((i: any) => i.kind === 'notice').slice(before);
    assert.ok(!fresh.some((i: any) => i.level === 'approval'), 'no approval card');
    assert.ok(fresh.some((i: any) => /Restart Completed/.test(i.title) && /continues the task automatically/.test(i.body)), 'completion notice');
    await waitUntil(async () => (await api(t, 'GET', `/conversations/${convId}`)).items
      .some((i: any) => i.kind === 'user' && /^\(Automatic message\) The AI Terminal service restarted/.test(i.text)), 15000, 'the conversation continues by itself');
    assert.equal((await supStatus(t)).pid, supPid, 'the supervisor itself was not restarted');
    assert.ok(await qaStatus(t.qaPort), 'QA API untouched by the terminal restart');
  });
});

describe('no supervisor', () => {
  let t: TestEnv;
  let svc: ChildProcess;
  before(async () => { t = await makeEnv(); svc = await startService(t); await login(t); });
  after(() => { killTree(svc); cleanup(t); });

  test('Scenario D: without a supervisor nothing restarts; the user gets manual steps', async () => {
    const c = await api(t, 'POST', '/conversations', {});
    const r = await internal(t, { service: 'qa-backend', reason: 'server change', conversationId: c.id });
    assert.equal(r.body.outcome, 'manual');
    assert.match(r.body.message, /supervisor is not running/);
    const self = await internal(t, { service: 'ai-terminal', reason: 'x', conversationId: c.id });
    assert.equal(self.body.outcome, 'manual', 'never an unsafe in-process self restart');
    const n = (await api(t, 'GET', `/conversations/${c.id}`)).items.filter((i: any) => i.kind === 'notice').at(-1);
    assert.ok(n.commands.includes('npm run ai-terminal'));
  });
});

describe('crash loop', () => {
  let t: TestEnv;
  let sup: ChildProcess;
  before(async () => {
    t = await makeEnv({ AI_SUPERVISOR_SERVICES: 'api', AI_SUPERVISOR_API_ENTRY: FAKE_API_ENTRY, FAKE_QA_CRASH: '1' });
    sup = startNode(path.join('ai-terminal', 'supervisor.ts'), t.env);
    await waitUntil(() => fs.existsSync(path.join(t.dir, 'runtime', 'supervisor.json')), 20000, 'supervisor up');
  });
  after(() => { killTree(sup); cleanup(t); });

  test('a service that keeps crashing is left stopped after a bounded number of restarts', async () => {
    const st = await waitUntil(async () => { const s = await supStatus(t); return s.services[0].status === 'failed' ? s : null; }, 60000, 'failed state');
    assert.equal(st.services[0].status, 'failed');
    await new Promise((r) => setTimeout(r, 3000));
    assert.equal((await supStatus(t)).services[0].status, 'failed', 'no further restarts');
  });
});
