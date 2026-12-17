import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, ChildProcess } from 'node:child_process';

export const ROOT = path.resolve(__dirname, '..', '..');
export const TSX = require.resolve('tsx/cli', { paths: [ROOT] });
export const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.cjs');
export const FAKE_QA = path.join(__dirname, 'fake-qa-api.cjs');
export const FAKE_CODEX = path.join(__dirname, 'fake-codex.cjs');

export async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}

export interface TestEnv { dir: string; env: NodeJS.ProcessEnv; port: number; supPort: number; qaPort: number; uiPort: number; origin: string; base: string }

/** Isolated environment: temporary data folder, free ports, the fake CLI. Nothing points at the real data/ folder. */
export async function makeEnv(extra: NodeJS.ProcessEnv = {}): Promise<TestEnv> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-terminal-test-'));
  const [port, supPort, qaPort, uiPort] = [await freePort(), await freePort(), await freePort(), await freePort()];
  const env: NodeJS.ProcessEnv = {
    ...process.env, AI_TERMINAL_DATA_DIR: dir, AI_TERMINAL_PORT: String(port), AI_SUPERVISOR_PORT: String(supPort), DASHBOARD_PORT: String(qaPort), AI_UI_PORT: String(uiPort),
    CLAUDE_CODE_PATH: FAKE_CLAUDE, CODEX_CLI_PATH: FAKE_CODEX, FAKE_QA_STATE: path.join(dir, 'qa-state.json'), ...extra,
  };
  return { dir, env, port, supPort, qaPort, uiPort, origin: `http://localhost:${uiPort}`, base: `http://127.0.0.1:${port}` };
}

export function killTree(p: ChildProcess | null | undefined) {
  if (!p?.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true });
  else try { p.kill('SIGKILL'); } catch { /* gone */ }
}

export async function waitUntil<T>(fn: () => T | Promise<T>, timeoutMs = 15000, what = 'condition'): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v as NonNullable<T>; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${what}${last ? `: ${(last as Error).message}` : ''}`);
}

export function startNode(script: string, env: NodeJS.ProcessEnv, args: string[] = []): ChildProcess & { logs: string[] } {
  const p = spawn(process.execPath, [TSX, script, ...args], { cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }) as ChildProcess & { logs: string[] };
  p.logs = [];
  p.stdout!.on('data', (d) => p.logs.push(String(d)));
  p.stderr!.on('data', (d) => p.logs.push(String(d)));
  return p;
}

export async function startService(t: TestEnv) {
  const p = startNode(path.join('ai-terminal', 'service.ts'), t.env);
  await waitUntil(async () => (await request(t, 'GET', '/health', undefined, { noAuth: true })).status === 200, 30000, 'service health');
  return p;
}

let tokens = new Map<number, string>();
export const resetToken = (t: TestEnv) => tokens.delete(t.port);

/** Raw HTTP so tests control Origin and Host headers exactly. */
export function request(t: TestEnv, method: string, p: string, body?: unknown, opts: { origin?: string | null; host?: string; token?: string | null; noAuth?: boolean } = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: opts.host ?? `127.0.0.1:${t.port}` };
    const origin = opts.origin === undefined ? t.origin : opts.origin;
    if (origin) headers.origin = origin;
    const token = opts.token === undefined ? tokens.get(t.port) : opts.token;
    if (token && !opts.noAuth) headers['x-ai-token'] = token;
    const data = body === undefined ? undefined : JSON.stringify(body);
    if (data) headers['content-type'] = 'application/json';
    const r = http.request({ host: '127.0.0.1', port: t.port, method, path: p, headers }, (res) => {
      let s = '';
      res.on('data', (d) => (s += d));
      res.on('end', () => { let j: any = s; try { j = JSON.parse(s); } catch { /* text */ } resolve({ status: res.statusCode!, body: j }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

export async function login(t: TestEnv) {
  const r = await request(t, 'GET', '/handshake', undefined, { noAuth: true });
  if (r.status !== 200) throw new Error(`handshake ${r.status} ${JSON.stringify(r.body)}`);
  tokens.set(t.port, r.body.token);
  return r.body as { token: string; bootId: string };
}

/** Authenticated JSON call that throws on non-2xx. */
export async function api(t: TestEnv, method: string, p: string, body?: unknown) {
  const r = await request(t, method, p, body);
  if (r.status >= 300) throw Object.assign(new Error(`${method} ${p} -> ${r.status}: ${JSON.stringify(r.body)}`), { status: r.status, body: r.body });
  return r.body;
}

/** Collects the service's SSE events. */
export function events(t: TestEnv, since = 0, boot = '') {
  const list: any[] = [];
  let req: http.ClientRequest | null = null;
  const ready = new Promise<void>((resolve, reject) => {
    req = http.request({ host: '127.0.0.1', port: t.port, path: `/events?since=${since}&boot=${boot}`, headers: { host: `127.0.0.1:${t.port}`, 'x-ai-token': tokens.get(t.port)!, origin: t.origin } }, (res) => {
      let buf = '';
      res.on('data', (d) => {
        buf += d;
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = block.split('\n').find((l) => l.startsWith('data: '));
          if (line) list.push(JSON.parse(line.slice(6)));
        }
      });
      resolve();
    });
    req.on('error', (e) => { if (!(e as any).code?.includes('RESET')) reject(e); });
    req.end();
  });
  return {
    list, ready,
    waitFor: (pred: (e: any) => boolean, timeoutMs = 15000, what = 'event') => waitUntil(() => list.find(pred), timeoutMs, what),
    close: () => req?.destroy(),
  };
}

export function cleanup(t: TestEnv) {
  try { fs.rmSync(t.dir, { recursive: true, force: true }); } catch { /* still in use on Windows */ }
}
