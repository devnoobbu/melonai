import fs from 'node:fs';
import path from 'node:path';

import { currentProject } from './db';
import { projectDataDir } from './projects';
import * as XLSX from 'xlsx';
import * as docs from '../ai-terminal/context-docs';
import { RTM_NAME } from './rtm';
import { TEMPLATE_NAME as REPORT_NAME } from './test-report';
import { TEMPLATE_NAME as TEST_DATA_NAME } from './test-data-export';
import { TEMPLATE_NAME as DEFECT_NAME } from './defect-tracker-export';

// The documents uploaded in Melon Chat → Project knowledge (the team's templates live there), per project.
const REPO_ROOT = path.resolve(__dirname, '..');
/** The current project's Melon Chat folder (its chats and Project knowledge). */
export const aiDir = () => path.join(projectDataDir(currentProject()), 'ai-terminal');

export interface KnowledgeFile { name: string; uploadedAt: string; file: string; missing: boolean }

/** The newest uploaded .xlsx whose name matches, or null. missing = listed but its file is gone. */
export function newestKnowledgeXlsx(name: RegExp): KnowledgeFile | null {
  let docs: Record<string, any>[] = [];
  try { docs = JSON.parse(fs.readFileSync(path.join(aiDir(), 'context', 'index.json'), 'utf8')); } catch { /* no project knowledge yet */ }
  const t = docs.filter((d) => d.ext === 'xlsx' && name.test(String(d.name))).sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)))[0];
  if (!t) return null;
  const file = path.resolve(REPO_ROOT, t.file);
  return { name: t.name, uploadedAt: t.uploadedAt, file, missing: !fs.existsSync(file) };
}

// ---- The Knowledge page (Project tab): list, upload, preview, download. Same files and index as the Melon Chat. ----

export class KnowledgeError extends Error { constructor(public status: number, message: string) { super(message); } }
const wrap = <T>(fn: () => T): T => {
  try { return fn(); } catch (e) { throw new KnowledgeError((e as { status?: number }).status ?? 500, (e as Error).message); }
};

// The exports that fill a template from Project knowledge: the newest .xlsx whose name matches is the one in use.
// A function, not a constant: those modules import this one, so their patterns are not set yet while it loads.
const templates = (): [string, RegExp][] => [['RTM template', RTM_NAME], ['Test Report template', REPORT_NAME], ['Test Data template', TEST_DATA_NAME], ['Defect Tracker template', DEFECT_NAME]];

export function listKnowledge() {
  const list = docs.listDocs(currentProject());
  const inUse = new Map<string, string[]>();
  for (const [label, re] of templates()) {
    const t = list.filter((d) => d.ext === 'xlsx' && re.test(d.name)).sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))[0];
    if (t) inUse.set(t.id, [...(inUse.get(t.id) ?? []), label]);
  }
  return { docs: list.map((d) => ({ ...d, usedFor: inUse.get(d.id) ?? [] })), allowed: docs.ALLOWED_EXT, maxBytes: docs.MAX_DOC_BYTES };
}
export const addKnowledge = (name: string, buf: Buffer, description: string) => docs.addDoc(currentProject(), name, buf, description).catch((e) => { throw new KnowledgeError(e.status ?? 500, e.message); });
export const updateKnowledge = (id: string, description: unknown) => wrap(() => docs.updateDoc(currentProject(), id, { description: typeof description === 'string' ? description : undefined }));
export const removeKnowledge = (id: string) => wrap(() => docs.removeDoc(currentProject(), id));

/** The original file to send (inline for the browser's own viewers, or as a download). */
export function knowledgeFile(id: string) {
  const d = wrap(() => docs.getDoc(currentProject(), id));
  const file = docs.absPath(d.file);
  if (!fs.existsSync(file)) throw new KnowledgeError(404, 'The uploaded file is missing from the project folder');
  return { file, name: d.name, mime: docs.mimeOf(d.ext) };
}

const MAX_ROWS = 1000, MAX_COLS = 60, MAX_TEXT = 400_000;
export type Preview =
  | { kind: 'native' }                                                   // pdf, images: the browser shows the file itself
  | { kind: 'sheets'; sheets: { name: string; rows: string[][]; more: number }[] }
  | { kind: 'markdown' | 'text'; content: string; truncated: boolean; note?: string }
  | { kind: 'none'; note: string };

/** What the page shows for a document: tables for spreadsheets, formatted text for documents and slides. */
export function knowledgePreview(id: string): Preview {
  const d = wrap(() => docs.getDoc(currentProject(), id));
  if (d.ext === 'pdf' || ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(d.ext)) return { kind: 'native' };
  const file = docs.absPath(d.file);
  if (!fs.existsSync(file)) return { kind: 'none', note: 'The uploaded file is missing from the project folder.' };
  if (['xlsx', 'xls', 'csv'].includes(d.ext)) {
    const wb = XLSX.read(fs.readFileSync(file), { type: 'buffer', ...(d.ext === 'csv' ? { raw: true } : {}) });
    return {
      kind: 'sheets',
      sheets: wb.SheetNames.map((name) => {
        const all = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, blankrows: false, defval: '', raw: false });
        return { name, rows: all.slice(0, MAX_ROWS).map((r) => r.slice(0, MAX_COLS).map((v) => String(v ?? ''))), more: Math.max(0, all.length - MAX_ROWS) };
      }),
    };
  }
  // Word / PowerPoint: the text copy made on upload (headings, paragraphs; one section per slide).
  const src = d.text ? docs.absPath(d.text) : ['md', 'txt', 'json'].includes(d.ext) ? file : null;
  if (!src || !fs.existsSync(src)) return { kind: 'none', note: d.textError ?? 'No preview for this file: download it to open it.' };
  const buf = fs.readFileSync(src);
  let content = buf.subarray(0, MAX_TEXT).toString('utf8');
  if (d.ext === 'json') try { content = JSON.stringify(JSON.parse(content), null, 2); } catch { /* shortened or invalid: show as is */ }
  return {
    kind: d.ext === 'txt' || d.ext === 'json' ? 'text' : 'markdown', content, truncated: buf.length > MAX_TEXT,
    note: d.text ? 'Text only: formatting, images and layout are in the original (Download).' : undefined,
  };
}
