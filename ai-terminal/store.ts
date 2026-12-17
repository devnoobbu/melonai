import fs from 'node:fs';
import path from 'node:path';
import { CONV_DIR, Engine, PermissionMode, WorkMode, newId, projectAiDir, projectSlugs, readJson, writeJson } from './config';

export type NoticeLevel = 'info' | 'success' | 'warning' | 'approval' | 'error' | 'manual';
export interface NoticeAction { label: string; action: string; args?: Record<string, unknown>; kind?: 'primary' | 'danger' }

export type Item =
  | { id: string; kind: 'user'; at: string; text: string; attachments?: { id: string; name: string; ext: string; size: number }[] }
  | { id: string; kind: 'assistant'; at: string; text: string; streaming?: boolean }
  | { id: string; kind: 'tool'; at: string; toolUseId: string; name: string; input: any; status: 'running' | 'done' | 'error' | 'denied'; result?: string; parent?: string | null; background?: string }
  | { id: string; kind: 'permission'; at: string; requestId: string; toolName: string; input: any; description: string; reason: string; status: 'pending' | 'approved' | 'rejected' | 'expired'; canAlways: boolean; decidedAt?: string }
  | { id: string; kind: 'notice'; at: string; level: NoticeLevel; title: string; body: string; steps?: string[]; commands?: string[]; actions?: NoticeAction[]; resolved?: string | null }
  | { id: string; kind: 'result'; at: string; ok: boolean; durationMs: number; costUsd: number | null; turns: number; text?: string; model?: string; background?: number };

export interface ChangedFile { path: string; action: 'edited' | 'created' | 'written' | 'deleted'; at: string; count: number }

// An automatic run started by the dashboard (e.g. the RTM wording): one prompt, no tools, read-only in the chat.
// tools 'autofix' = the auto-review of a failed run: tools under the auto-fix policy (ai-terminal/auto-fix-policy.ts);
// edits = it may also change files under tests/ (auto-fix on), else it only reviews.
export interface AutoRun { kind: string; label: string; system: string; tools?: 'autofix'; edits?: boolean; runId?: number }

export interface Conversation {
  id: string; title: string; createdAt: string; updatedAt: string;
  project?: string;                // the Melon QA project the chat belongs to ('' / missing = none)
  engine: Engine;                  // which CLI runs this chat (older conversations: claude)
  model: string; mode: WorkMode; permissionMode: PermissionMode;
  sessionId: string | null;        // Claude Code session id (--resume) or Codex thread id (thread/resume)
  resolvedModel: string | null;    // the model the CLI reported in its last init message
  items: Item[]; changedFiles: ChangedFile[]; costUsd: number;
  auto?: AutoRun | null;
  autoContinue?: AutoContinue | null;
}

// Waiting for the usage limit to reset; the chat then continues by itself. Stored so a service restart keeps the wait.
export interface AutoContinue { at: string; noticeId: string; viewer?: string; attempts: number }

export type ConversationMeta = Omit<Conversation, 'items' | 'changedFiles' | 'auto'> & { preview: string; itemCount: number; auto: { kind: string; label: string } | null };

// ---- redaction: tool output can contain secrets (e.g. Claude reading .env); they are masked before anything is stored or shown ----

const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted private key]'],
  [/\b(sk-(?:ant-)?[A-Za-z0-9_-]{16,})\b/g, '[redacted key]'],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[redacted token]'],
  [/\b(xox[abposr]-[A-Za-z0-9-]{10,})\b/g, '[redacted token]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted key]'],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, '$1[redacted]'],
  [/\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, '[redacted jwt]'],
  // KEY=value / "key": "value" for names that look secret
  [/^(\s*(?:export\s+)?[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET)[A-Z0-9_]*\s*=\s*)(.+)$/gim, '$1[redacted]'],
  [/("(?:[a-z_]*?)(?:password|secret|token|apiKey|api_key|accessToken|refreshToken)"\s*:\s*")([^"]{4,})(")/gi, '$1[redacted]$3'],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

export function redactValue<T>(v: T): T {
  if (typeof v === 'string') return redact(v) as unknown as T;
  if (Array.isArray(v)) return v.map(redactValue) as unknown as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactValue(x)])) as T;
  return v;
}

export const clipText = (s: string, n = 20000) => (s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters not shown)` : s);

// ---- conversations: one JSON file each, cached in memory, written shortly after each change ----

// A project's chats are kept in its own folder; a chat without a project in CONV_DIR.
const convDir = (project?: string) => (project ? path.join(projectAiDir(project), 'conversations') : CONV_DIR);
const file = (c: Pick<Conversation, 'id' | 'project'>) => path.join(convDir(c.project), `${c.id.replace(/[^a-zA-Z0-9-]/g, '')}.json`);
const cache = new Map<string, Conversation>();
const dirty = new Map<string, NodeJS.Timeout>();

export function loadAll() {
  cache.clear();
  const dirs = [CONV_DIR, ...projectSlugs().map((p) => convDir(p))];
  for (const f of dirs.flatMap((d) => { try { return fs.readdirSync(d).map((n) => path.join(d, n)); } catch { return []; } })) {
    if (!f.endsWith('.json')) continue;
    const c = readJson<Conversation | null>(f, null);
    if (c?.id) cache.set(c.id, { ...c, engine: c.engine ?? 'claude', changedFiles: c.changedFiles ?? [], costUsd: c.costUsd ?? 0, resolvedModel: c.resolvedModel ?? null });
  }
}

export function meta(c: Conversation): ConversationMeta {
  const { items, changedFiles, auto, ...rest } = c;
  const firstUser = items.find((i) => i.kind === 'user') as { text: string } | undefined;
  return { ...rest, preview: (firstUser?.text ?? '').slice(0, 120), itemCount: items.length, auto: auto ? { kind: auto.kind, label: auto.label } : null };
}

/** The chats of one project ('' = those without a project); no argument = all of them. */
export const list = (project?: string) => [...cache.values()].filter((c) => project === undefined || (c.project ?? '') === project).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(meta);
export const get = (id: string) => cache.get(id);

export function create(init: Pick<Conversation, 'model' | 'mode' | 'permissionMode'> & { engine?: Engine; title?: string; auto?: AutoRun; project?: string }): Conversation {
  const now = new Date().toISOString();
  const c: Conversation = { id: newId(), title: init.title || 'New chat', createdAt: now, updatedAt: now, ...(init.project ? { project: init.project } : {}), engine: init.engine ?? 'claude', model: init.model, mode: init.mode, permissionMode: init.permissionMode, sessionId: null, resolvedModel: null, items: [], changedFiles: [], costUsd: 0, auto: init.auto ?? null };
  cache.set(c.id, c);
  save(c, true);
  return c;
}

export function save(c: Conversation, now = false) {
  c.updatedAt = new Date().toISOString();
  const pending = dirty.get(c.id);
  if (pending) clearTimeout(pending);
  const write = () => { dirty.delete(c.id); if (cache.has(c.id)) { fs.mkdirSync(convDir(c.project), { recursive: true }); writeJson(file(c), c); } };
  if (now) write(); else dirty.set(c.id, setTimeout(write, 400));
}

export function flushAll() {
  for (const [id, t] of dirty) { clearTimeout(t); const c = cache.get(id); if (c) writeJson(file(c), c); }
  dirty.clear();
}

export function remove(id: string) {
  const t = dirty.get(id);
  if (t) clearTimeout(t);
  dirty.delete(id);
  const c = cache.get(id);
  cache.delete(id);
  try { fs.unlinkSync(file(c ?? { id })); } catch { /* already gone */ }
}

export function addItem<T extends Item>(c: Conversation, item: Omit<T, 'id' | 'at'> & Partial<Pick<T, 'id' | 'at'>>): T {
  const full = { id: newId(), at: new Date().toISOString(), ...item } as T;
  c.items.push(full);
  save(c);
  return full;
}

export function findItem(c: Conversation, id: string) { return c.items.find((i) => i.id === id); }

/** A page of items: the newest `limit` (0 = all) before the item `before` (cursor; an unknown id gives an empty page). */
export function page(c: Conversation, limit: number, before: string | null): { items: Item[]; olderCount: number } {
  let end = c.items.length;
  if (before) { const i = c.items.findIndex((x) => x.id === before); end = i < 0 ? 0 : i; }
  const start = limit > 0 ? Math.max(0, end - limit) : 0;
  return { items: c.items.slice(start, end), olderCount: start };
}

export function noteFileChange(c: Conversation, filePath: string, action: ChangedFile['action']) {
  const existing = c.changedFiles.find((f) => f.path === filePath);
  const at = new Date().toISOString();
  if (existing) { existing.count++; existing.at = at; if (action !== 'edited') existing.action = action; }
  else c.changedFiles.push({ path: filePath, action, at, count: 1 });
  save(c);
}
