import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { cliStatus } from '../ai-terminal/cli';
import { LOG_DIR, SERVICE_PORT, SUPERVISOR_FILE, readJson } from '../ai-terminal/config';

// The AI Terminal is its own process (ai-terminal/service.ts). The QA API only reports on it and can launch its
// supervisor, detached, so the terminal survives restarts of this API.

const ROOT = path.resolve(__dirname, '..');

async function serviceUp() {
  try { return (await fetch(`http://127.0.0.1:${SERVICE_PORT}/health`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; }
}

function supervisorAlive() {
  const f = readJson<{ pid?: number } | null>(SUPERVISOR_FILE, null);
  if (!f?.pid) return false;
  try { process.kill(f.pid, 0); return true; } catch { return false; }
}

export async function aiTerminalStatus() {
  const [up, cli] = await Promise.all([serviceUp(), cliStatus().catch(() => null)]);
  return { service: { running: up, port: SERVICE_PORT }, supervisor: { running: supervisorAlive() }, cli };
}

export async function startAiTerminal() {
  if (await serviceUp()) return { started: false, message: 'The AI Terminal service is already running.' };
  if (supervisorAlive()) return { started: false, message: 'The AI Terminal supervisor is running and is (re)starting the service; try again in a few seconds.' };
  const tsx = require.resolve('tsx/cli', { paths: [ROOT] });
  const out = fs.openSync(path.join(LOG_DIR, 'supervisor-launch.log'), 'a');
  const child = spawn(process.execPath, [tsx, path.join('ai-terminal', 'supervisor.ts')], { cwd: ROOT, detached: true, windowsHide: true, stdio: ['ignore', out, out] });
  child.unref();
  fs.closeSync(out);
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await serviceUp()) return { started: true, message: 'AI Terminal service started (supervised, independent of this API).' };
  }
  return { started: false, message: 'The service did not answer within 20 seconds. See data/ai-terminal/logs/terminal.log and supervisor-launch.log.' };
}
