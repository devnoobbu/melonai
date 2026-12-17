import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FAKE_CLAUDE } from './helpers';

// Point the Melon Chat at a temporary data folder BEFORE its modules load.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-terminal-unit-'));
process.env.AI_TERMINAL_DATA_DIR = dir;

let store: typeof import('../store');
let cli: typeof import('../cli');
let config: typeof import('../config');
before(async () => {
  config = await import('../config');
  store = await import('../store');
  cli = await import('../cli');
});

test('data lives in the isolated folder, not in data/ (QA database untouched)', () => {
  assert.equal(config.AI_DIR, path.resolve(dir));
  assert.ok(!config.AI_DIR.startsWith(path.join(config.REPO_ROOT, 'data')));
});

test('redaction masks secrets in command output', () => {
  const r = store.redact([
    'OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz123456',
    'APP_PASSWORD=hunter2',
    'export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123',
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz.123',
    '{"password": "p@ssw0rd!", "user": "bob"}',
    'BASE_URL=https://example.com',
    'const API_KEY = process.env.X',
  ].join('\n'));
  assert.ok(!r.includes('sk-abcdefghijklmnop'));
  assert.ok(!r.includes('hunter2'));
  assert.ok(!r.includes('ghp_abcdefghij'));
  assert.ok(!r.includes('abcdefghijklmnopqrstuvwxyz.123'));
  assert.ok(!r.includes('p@ssw0rd!'));
  assert.ok(r.includes('BASE_URL=https://example.com'), 'non-secret values stay readable');
  assert.ok(r.includes('const API_KEY = process.env.X'), 'code is not mangled');
});

test('conversations persist to disk and reload', () => {
  const c = store.create({ model: 'sonnet', mode: 'qa', permissionMode: 'default' });
  store.addItem(c, { kind: 'user', text: 'hello there' } as any);
  store.noteFileChange(c, 'src/a.ts', 'edited');
  store.flushAll();
  const file = path.join(config.CONV_DIR, `${c.id}.json`);
  assert.ok(fs.existsSync(file));
  store.loadAll();
  const back = store.get(c.id)!;
  assert.equal(back.mode, 'qa');
  assert.equal(back.model, 'sonnet');
  assert.equal(back.items[0].kind, 'user');
  assert.equal(back.changedFiles[0].path, 'src/a.ts');
  assert.equal(store.list().find((m) => m.id === c.id)?.preview, 'hello there');
  store.remove(c.id);
  assert.ok(!fs.existsSync(file));
  assert.equal(store.get(c.id), undefined);
});

test('conversation pages: newest first, then older ones by cursor, no gaps or duplicates', () => {
  const c = store.create({ model: '', mode: 'dev', permissionMode: 'default' });
  for (let i = 0; i < 120; i++) store.addItem(c, { kind: 'user', text: `m${i}` } as any);
  const all = store.page(c, 0, null);
  assert.equal(all.items.length, 120, 'no limit: everything, as before');
  assert.equal(all.olderCount, 0);
  const p1 = store.page(c, 50, null);
  assert.deepEqual(p1.items.map((i: any) => i.text), Array.from({ length: 50 }, (_, i) => `m${70 + i}`));
  assert.equal(p1.olderCount, 70);
  const p2 = store.page(c, 50, p1.items[0].id);
  assert.equal(p2.items.at(-1)!.id, c.items[69].id, 'the page ends right before the cursor');
  assert.equal(p2.olderCount, 20);
  const p3 = store.page(c, 50, p2.items[0].id);
  assert.equal(p3.items.length, 20);
  assert.equal(p3.olderCount, 0);
  const ids = [...p3.items, ...p2.items, ...p1.items].map((i) => i.id);
  assert.deepEqual(ids, c.items.map((i) => i.id), 'pages join up to the whole history');
  assert.deepEqual(store.page(c, 50, 'nope').items, [], 'unknown cursor: empty page');
  store.remove(c.id);
});

test('config stores preferences only and validates them', () => {
  const c = config.saveConfig({ defaultModel: 'sonnet', defaultMode: 'qa', autoRestart: false, idleMinutes: 9999 } as any);
  assert.equal(c.defaultModel, 'sonnet');
  assert.equal(c.idleMinutes, 240, 'clamped');
  assert.throws(() => config.saveConfig({ workingDir: path.join(dir, 'does-not-exist') }));
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.deepEqual(Object.keys(raw).sort(), ['autoContinueOnLimit', 'autoRestart', 'cliPath', 'codexDefaultModel', 'codexPath', 'defaultEngine', 'defaultMode', 'defaultModel', 'defaultPermissionMode', 'idleMinutes', 'workingDir']);
  assert.equal(config.saveConfig({ defaultEngine: 'gemini' } as any).defaultEngine, 'claude', 'unknown engines are ignored');
  config.saveConfig({ defaultModel: '', defaultMode: 'dev', autoRestart: true, idleMinutes: 20 });
});

test('CLI missing: a configured path that does not exist is reported, not crashed on', async () => {
  config.saveConfig({ cliPath: path.join(dir, 'nope', 'claude.exe') });
  const s = await cli.cliStatus(true);
  assert.equal(s.installed, false);
  assert.match(s.error ?? '', /does not exist/);
  assert.throws(() => cli.spawnCli(['--version']), /not installed/);
  config.saveConfig({ cliPath: '' });
});

test('CLI installed + logged in: version and non-secret auth fields only', async () => {
  config.saveConfig({ cliPath: FAKE_CLAUDE });
  const s = await cli.cliStatus(true);
  assert.equal(s.installed, true);
  assert.equal(s.launches, true);
  assert.equal(s.version, '9.9.9');
  assert.deepEqual(s.auth, { loggedIn: true, method: 'claude.ai', subscriptionType: 'pro', provider: 'firstParty', email: 'secret@example.com' });
  assert.ok(!JSON.stringify(s).includes('org-secret'), 'org id is not passed on');
});

test('CLI installed but not authenticated', async () => {
  process.env.FAKE_CLAUDE_AUTH = 'out';
  const s = await cli.cliStatus(true);
  delete process.env.FAKE_CLAUDE_AUTH;
  assert.equal(s.auth?.loggedIn, false);
});

test('models are discovered from the CLI handshake, not hard-coded', async () => {
  const models = await cli.discoverModels(true);
  assert.deepEqual(models.map((m) => m.value), ['default', 'sonnet']);
  config.saveConfig({ cliPath: '' });
});

test('npm .cmd shims are resolved to what they launch (no shell needed)', () => {
  const shim = path.join(dir, 'claude.cmd');
  fs.writeFileSync(shim, '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n');
  const t = cli.spawnTarget(shim);
  assert.equal(t.command, process.execPath);
  assert.equal(t.prefix[0], path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'));
  const native = path.join(dir, 'claude2.cmd');
  fs.writeFileSync(native, '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n');
  assert.equal(cli.spawnTarget(native).command, path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
  // Current npm shims first test for a bundled "%dp0%\node.exe": that is the interpreter, not what the shim launches.
  const codex = path.join(dir, 'codex.cmd');
  fs.writeFileSync(codex, '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  const ct = cli.spawnTarget(codex);
  assert.equal(ct.command, process.execPath);
  assert.equal(ct.prefix[0], path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
});

test('install plan is a fixed official command for this OS', () => {
  const p = cli.installPlan();
  assert.match(p.display, /claude\.ai\/install\.(ps1|sh)/);
  assert.ok(p.manual.length >= 2);
  assert.ok(cli.compareVersions('2.1.300', '2.1.295') > 0);
  assert.equal(cli.compareVersions('1.0.0', '1.0.0'), 0);
});
