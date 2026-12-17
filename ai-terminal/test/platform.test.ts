import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, ChildProcess } from 'node:child_process';
import { ROOT, TSX, freePort, killTree, waitUntil } from './helpers';

// The real QA API, run from a temporary copy of the code with no projects of its own: the test makes one there, so the real
// projects (and their databases) are never opened by the test server. The Melon Chat service is deliberately NOT running.

let dir: string;
let port: number;
let api: ChildProcess;
const PROJECT = 'test-project';
const projectsDir = path.join(ROOT, 'projects');
// The real projects: their names and database hashes before the tests, compared after.
const snapshot = () => {
  let slugs: string[] = [];
  try { slugs = fs.readdirSync(projectsDir).sort(); } catch { /* none */ }
  return slugs.map((p) => { const f = path.join(projectsDir, p, 'data', 'dashboard.db'); return `${p}:${fs.existsSync(f) ? crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex') : '-'}`; }).join('\n');
};
let before_ = '';

function get(p: string, method = 'GET', opts: { project?: string; body?: unknown } = { project: PROJECT }): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(opts.project ? { 'x-melon-project': opts.project } : {}), ...(opts.body ? { 'content-type': 'application/json' } : {}) };
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let s = ''; res.on('data', (d) => (s += d));
      res.on('end', () => { let b: any = s; try { b = JSON.parse(s); } catch { /* text */ } resolve({ status: res.statusCode!, body: b }); });
    });
    r.on('error', reject);
    r.end(opts.body ? JSON.stringify(opts.body) : undefined);
  });
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-platform-test-'));
  before_ = snapshot();
  for (const d of ['server', 'ai-terminal', 'reporters']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  fs.mkdirSync(path.join(dir, 'data'));
  port = await freePort();
  const termPort = await freePort();
  api = spawn(process.execPath, [TSX, path.join('server', 'index.ts')], { cwd: dir, windowsHide: true, env: { ...process.env, DASHBOARD_PORT: String(port), AI_TERMINAL_PORT: String(termPort), AI_TERMINAL_DATA_DIR: path.join(dir, 'data', 'ai-terminal') }, stdio: 'ignore' });
  await waitUntil(async () => (await get('/api/status', 'GET', {}).catch(() => null))?.status === 200, 60000, 'QA API copy');
  const made = await get('/api/projects', 'POST', { body: { name: 'Test project' } });
  assert.equal(made.body.slug, PROJECT);
  const tc = await get('/api/test-cases', 'POST', { project: PROJECT, body: { fields: { module: 'Login', name: 'Sign in' }, reason: 'test' } });
  assert.equal(tc.body.id, 'TC-001', 'a new project starts at TC-001');
});
after(() => {
  killTree(api);
  try { fs.unlinkSync(path.join(dir, 'node_modules')); } catch { /* junction */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* locked on Windows */ }
});

test('a request without a project is refused; an unknown project is not found', async () => {
  assert.equal((await get('/api/test-cases', 'GET', {})).status, 400);
  assert.equal((await get('/api/test-cases', 'GET', { project: 'no-such-project' })).status, 404);
  assert.deepEqual((await get('/api/projects', 'GET', {})).body.map((p: any) => p.slug), [PROJECT]);
});

test('existing QA endpoints answer as before', async () => {
  const cases = await get('/api/test-cases');
  assert.equal(cases.status, 200);
  assert.ok(Array.isArray(cases.body) && cases.body.length > 0, 'test cases load');
  assert.ok('last_status' in cases.body[0] && 'automated' in cases.body[0] && 'locked' in cases.body[0]);
  for (const p of ['/api/runs', '/api/status', '/api/bugs', '/api/issues', '/api/trash', '/api/stories', '/api/settings/export']) {
    assert.equal((await get(p)).status, 200, p);
  }
  const run = (await get('/api/runs')).body[0];
  if (run) assert.equal((await get(`/api/runs/${run.id}`)).status, 200);
});

test('QA platform works while the Melon Chat service is down', async () => {
  const s = await get('/api/ai-terminal/status');
  assert.equal(s.status, 200);
  assert.equal(s.body.service.running, false);
  assert.ok('cli' in s.body);
  assert.equal((await get('/api/test-cases')).status, 200);
});

test('the real projects and their databases were not modified by these tests', () => {
  assert.equal(snapshot(), before_);
});
