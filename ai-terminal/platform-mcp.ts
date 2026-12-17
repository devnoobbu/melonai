/**
 * MCP server (stdio, JSON-RPC 2.0) started by Claude Code for each AI Terminal session. It gives Claude three tools that
 * talk to the AI Terminal service: platform_status, restart_service and notify_user. The service, not this script, decides
 * whether a restart may happen, so Claude cannot restart anything the restart controller would not allow.
 */
import readline from 'node:readline';

const BASE = process.env.AI_TERMINAL_URL ?? '';
const TOKEN = process.env.AI_TERMINAL_TOKEN ?? '';
const CONV = process.env.AI_CONVERSATION_ID ?? '';

const TOOLS = [
  {
    name: 'platform_status',
    description: 'Shows the live runtime of the QA platform: which processes run (QA API, dashboard UI, AI Terminal service), whether the supervisor manages them (so they can be restarted from here), how each one reloads changes, whether an automation run is active and how many Claude sessions are working.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'restart_service',
    description: 'Restarts one platform service after code changes that need it. The restart controller checks safety: it restarts at once when safe, asks the user for approval when it could interrupt something (active automation run, other running Claude sessions, automatic restarts turned off), or returns manual steps when the service is not managed. Never retry a restart that was refused or is waiting for approval. Restarting ai-terminal ends your turn; the conversation then continues by itself, so call it last.',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', enum: ['qa-backend', 'dashboard-ui', 'ai-terminal'], description: 'qa-backend = Express API (server/*.ts); dashboard-ui = Vite dev server; ai-terminal = the service hosting this session' },
        reason: { type: 'string', description: 'What changed and why it needs a restart (shown to the user)' },
      },
      required: ['service', 'reason'], additionalProperties: false,
    },
  },
  {
    name: 'notify_user',
    description: 'Shows a notification in the AI Terminal that stays until the user dismisses it. Use it when the user must act (manual restart, login, missing dependency) or for important warnings. Give exact steps and commands taken from the real project configuration.',
    inputSchema: {
      type: 'object',
      properties: {
        level: { type: 'string', enum: ['info', 'success', 'warning', 'error', 'manual'] },
        title: { type: 'string' },
        message: { type: 'string', description: 'What was attempted, what worked, what failed and why' },
        steps: { type: 'array', items: { type: 'string' }, description: 'What the user needs to do, in order' },
        commands: { type: 'array', items: { type: 'string' }, description: 'Shell commands the user can copy' },
      },
      required: ['level', 'title', 'message'], additionalProperties: false,
    },
  },
];

async function call(path: string, body: unknown) {
  const r = await fetch(`${BASE}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-ai-token': TOKEN }, body: JSON.stringify({ conversationId: CONV, ...(body as object) }),
    signal: AbortSignal.timeout(120_000),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `AI Terminal service answered ${r.status}`);
  return j;
}

async function runTool(name: string, args: any): Promise<{ text: string; isError?: boolean }> {
  try {
    if (name === 'platform_status') return { text: JSON.stringify(await call('/internal/platform-status', {}), null, 2) };
    if (name === 'restart_service') {
      const r = await call('/internal/restart', { service: args?.service, reason: args?.reason });
      return { text: r.message, isError: r.outcome === 'failed' };
    }
    if (name === 'notify_user') { await call('/internal/notify', args ?? {}); return { text: 'Notification shown to the user.' }; }
    return { text: `Unknown tool ${name}`, isError: true };
  } catch (e) {
    return { text: `Platform tool failed: ${(e as Error).message}. The AI Terminal service may be restarting; do not retry in a loop.`, isError: true };
  }
}

const write = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + '\n');

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined) return; // notifications (e.g. notifications/initialized)
  if (method === 'initialize') {
    return write({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'platform', version: '1.0.0' } } });
  }
  if (method === 'ping') return write({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') return write({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  if (method === 'tools/call') {
    const r = await runTool(params?.name, params?.arguments);
    return write({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: r.text }], isError: !!r.isError } });
  }
  write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
});
