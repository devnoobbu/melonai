/**
 * Shell tab: a real PowerShell in the project folder, for manual git pull / push and the like.
 * Output streams to the browser over SSE, keystrokes come back as POSTs. Only reachable from this
 * machine and from the dashboard's own pages (loopback address, localhost Host, same-site request).
 */
import { Router, Request, Response, NextFunction } from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import * as pty from 'node-pty';

const ROOT = path.resolve(__dirname, '..');
const SCROLLBACK = 200_000; // characters kept for re-attaching after a tab switch or page reload
const MAX_SESSIONS = 4;

type Session = { id: string; term: pty.IPty; buffer: string; exited: number | null; clients: Set<Response>; startedAt: string };
const sessions = new Map<string, Session>();

const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

function localOnly(req: Request, res: Response, next: NextFunction) {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  const site = req.headers['sec-fetch-site'];
  const origin = req.headers.origin;
  let originOk = true;
  if (origin) { try { originOk = LOCAL_HOSTS.includes(new URL(origin).hostname); } catch { originOk = false; } }
  if (!LOOPBACK.includes(req.socket.remoteAddress ?? '') || !LOCAL_HOSTS.includes(host) || site === 'cross-site' || !originOk) {
    return res.status(403).json({ error: 'The shell is only available from the dashboard on this machine' });
  }
  next();
}

function shellCommand(): [string, string[]] {
  if (process.platform === 'win32') return ['powershell.exe', ['-NoLogo']];
  return [process.env.SHELL || 'bash', []];
}

const dims = (v: unknown, fallback: number, max: number) => Math.min(max, Math.max(2, Math.floor(Number(v)) || fallback));

function broadcast(s: Session, event: string, data: unknown) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of s.clients) c.write(msg);
}

function create(cols: number, rows: number): Session {
  const [file, args] = shellCommand();
  const term = pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd: ROOT, env: process.env as Record<string, string> });
  const s: Session = { id: crypto.randomUUID(), term, buffer: '', exited: null, clients: new Set(), startedAt: new Date().toISOString() };
  term.onData((d) => {
    s.buffer = (s.buffer + d).slice(-SCROLLBACK);
    broadcast(s, 'out', d);
  });
  term.onExit(({ exitCode }) => {
    s.exited = exitCode;
    broadcast(s, 'exit', exitCode);
    setTimeout(() => sessions.delete(s.id), 60_000); // let an attached tab show the exit, then forget it
  });
  sessions.set(s.id, s);
  return s;
}

export const shellRouter = Router();
shellRouter.use(localOnly);

shellRouter.get('/', (_req, res) => {
  res.json([...sessions.values()].filter((s) => s.exited === null).map((s) => ({ id: s.id, startedAt: s.startedAt })));
});

shellRouter.post('/', (req, res) => {
  if ([...sessions.values()].filter((s) => s.exited === null).length >= MAX_SESSIONS) {
    return res.status(409).json({ error: `At most ${MAX_SESSIONS} shells can be open. Close one first.` });
  }
  try {
    const s = create(dims(req.body?.cols, 100, 500), dims(req.body?.rows, 30, 200));
    res.status(201).json({ id: s.id });
  } catch (e) { res.status(500).json({ error: (e as Error).message }); }
});

shellRouter.get('/:id/stream', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Shell not found (the server may have restarted)' });
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.write(`event: out\ndata: ${JSON.stringify(s.buffer)}\n\n`);
  if (s.exited !== null) res.write(`event: exit\ndata: ${s.exited}\n\n`);
  s.clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => { clearInterval(ping); s.clients.delete(res); });
});

shellRouter.post('/:id/input', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s || s.exited !== null) return res.status(404).json({ error: 'Shell not running' });
  const data = req.body?.data;
  if (typeof data !== 'string' || data.length > 100_000) return res.status(400).json({ error: 'Bad input' });
  s.term.write(data);
  res.json({ ok: true });
});

shellRouter.post('/:id/resize', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s || s.exited !== null) return res.status(404).json({ error: 'Shell not running' });
  try { s.term.resize(dims(req.body?.cols, 100, 500), dims(req.body?.rows, 30, 200)); } catch { /* resizing a dying pty */ }
  res.json({ ok: true });
});

shellRouter.delete('/:id', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Shell not found' });
  if (s.exited === null) try { s.term.kill(); } catch { /* already gone */ }
  sessions.delete(s.id);
  res.json({ ok: true });
});

// Don't leave orphaned shells behind when the API stops.
const killAll = () => { for (const s of sessions.values()) if (s.exited === null) try { s.term.kill(); } catch { /* ignore */ } };
process.on('exit', killAll);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { killAll(); process.exit(0); });
