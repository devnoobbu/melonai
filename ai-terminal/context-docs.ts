/**
 * Project knowledge: reference documents the user uploads (approved BRD, specs, screenshots...), like a Claude project's
 * knowledge. They are NOT loaded into every turn: the system prompt only lists them, and Claude opens one when the user asks
 * it to refer to it. Office files get a plain-text copy next to them, because Claude Code reads PDFs, images and text natively
 * but not .docx / .xlsx / .pptx. Each project's live in projects/<slug>/data/ai-terminal/context (git-ignored, never leaves the laptop).
 */
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { REPO_ROOT, newId, projectAiDir, readJson, writeJson } from './config';

// Every project has its own knowledge (projects/<slug>/data/ai-terminal/context); '' = the shared folder (no project).
export const contextDir = (project: string) => path.join(projectAiDir(project), 'context');
const filesDir = (project: string) => path.join(contextDir(project), 'files');
const textDir = (project: string) => path.join(contextDir(project), 'text');
const indexFile = (project: string) => path.join(contextDir(project), 'index.json');
export const MAX_DOC_BYTES = 50 * 1024 * 1024;

// The common document types. Claude reads the first group directly; the second gets an extracted text copy.
const NATIVE = ['pdf', 'md', 'txt', 'csv', 'json', 'png', 'jpg', 'jpeg', 'gif', 'webp'];
const EXTRACT = ['docx', 'xlsx', 'xls', 'pptx'];
export const ALLOWED_EXT = [...NATIVE, ...EXTRACT];

export interface ContextDoc {
  id: string; name: string; ext: string; size: number; description: string; uploadedAt: string;
  file: string;          // repo-relative path of the original
  text: string | null;   // repo-relative path of the extracted text copy (office files)
  textError?: string;
}

// Repo-relative when the data folder is inside the repository (normal use), absolute otherwise (AI_TERMINAL_DATA_DIR).
const rel = (abs: string) => { const r = path.relative(REPO_ROOT, abs); return (r.startsWith('..') || path.isAbsolute(r) ? abs : r).split(path.sep).join('/'); };
const load = (project: string) => readJson<ContextDoc[]>(indexFile(project), []);
const save = (project: string, docs: ContextDoc[]) => { fs.mkdirSync(contextDir(project), { recursive: true }); writeJson(indexFile(project), docs); };
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

export const listDocs = (project: string) => load(project);
export const getDoc = (project: string, id: string) => load(project).find((d) => d.id === id) ?? (() => { throw fail(404, 'Document not found'); })();
export const absPath = (p: string) => path.resolve(REPO_ROOT, p);

/** A safe file name (no folders, no reserved characters) that does not clash with an existing document. */
function uniqueName(raw: string, taken: Set<string>) {
  const base = path.basename(raw).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim().slice(0, 140) || 'document';
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  let name = base;
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${stem} (${i})${ext}`;
  return name;
}

const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');
const xmlText = (xml: string, para: RegExp, tab?: RegExp) =>
  decode((tab ? xml.replace(tab, '\t') : xml).replace(para, '\n').replace(/<[^>]+>/g, '')).replace(/\n{3,}/g, '\n\n').trim();

async function extractText(buf: Buffer, ext: string): Promise<string> {
  if (ext === 'xlsx' || ext === 'xls') {
    const wb = XLSX.read(buf, { type: 'buffer' });
    return wb.SheetNames.map((n) => `## Sheet: ${n}\n\n${XLSX.utils.sheet_to_csv(wb.Sheets[n], { blankrows: false })}`).join('\n\n');
  }
  const zip = await JSZip.loadAsync(buf);
  if (ext === 'docx') {
    const xml = await zip.file('word/document.xml')?.async('string');
    if (!xml) throw new Error('word/document.xml not found');
    return xmlText(xml.replace(/<w:br\/>/g, '\n'), /<\/w:p>/g, /<w:tab\/>/g);
  }
  // pptx: slides in their numeric order, one heading per slide
  const slides = Object.keys(zip.files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
  const parts = await Promise.all(slides.map(async (f, i) => `## Slide ${i + 1}\n\n${xmlText(await zip.file(f)!.async('string'), /<\/a:p>/g)}`));
  return parts.join('\n\n');
}

export async function addDoc(project: string, rawName: string, buf: Buffer, description = ''): Promise<ContextDoc> {
  const ext = path.extname(rawName).slice(1).toLowerCase();
  if (!ALLOWED_EXT.includes(ext)) throw fail(415, `".${ext || '?'}" files are not supported. Use one of: ${ALLOWED_EXT.join(', ')}`);
  if (!buf.length) throw fail(400, 'The file is empty');
  if (buf.length > MAX_DOC_BYTES) throw fail(413, `The file is larger than ${MAX_DOC_BYTES / 1024 / 1024} MB`);
  const docs = load(project);
  const name = uniqueName(rawName, new Set(docs.map((d) => d.name.toLowerCase())));
  fs.mkdirSync(filesDir(project), { recursive: true });
  const file = path.join(filesDir(project), name);
  fs.writeFileSync(file, buf);
  const doc: ContextDoc = { id: newId(), name, ext, size: buf.length, description: String(description).slice(0, 500), uploadedAt: new Date().toISOString(), file: rel(file), text: null };
  if (EXTRACT.includes(ext)) {
    try {
      fs.mkdirSync(textDir(project), { recursive: true });
      const out = path.join(textDir(project), `${name}.md`);
      fs.writeFileSync(out, `# ${name} (text extracted from the original)\n\n${await extractText(buf, ext)}\n`);
      doc.text = rel(out);
    } catch (e) {
      doc.textError = `Text could not be extracted: ${(e as Error).message}`;
    }
  }
  docs.push(doc);
  save(project, docs);
  return doc;
}

export function updateDoc(project: string, id: string, patch: { description?: string }) {
  const docs = load(project);
  const doc = docs.find((d) => d.id === id);
  if (!doc) throw fail(404, 'Document not found');
  if (typeof patch.description === 'string') doc.description = patch.description.trim().slice(0, 500);
  save(project, docs);
  return doc;
}

export function removeDoc(project: string, id: string) {
  const docs = load(project);
  const doc = docs.find((d) => d.id === id);
  if (!doc) throw fail(404, 'Document not found');
  for (const f of [doc.file, doc.text]) if (f) try { fs.unlinkSync(absPath(f)); } catch { /* already gone */ }
  save(project, docs.filter((d) => d.id !== id));
  return { ok: true };
}

const MIME: Record<string, string> = {
  pdf: 'application/pdf', md: 'text/markdown; charset=utf-8', txt: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8', json: 'application/json',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
export const mimeOf = (ext: string) => MIME[ext] ?? 'application/octet-stream';

/** The part of the system prompt about project knowledge: what exists and when (not) to open it. */
export function contextPrompt(project: string) {
  const docs = load(project);
  const list = docs.length
    ? docs.map((d) => `- ${d.name}${d.description ? ` — ${d.description}` : ''}\n    file: ${d.file}${d.text ? `\n    text copy (read this one): ${d.text}` : ''}`).join('\n')
    : '- (none uploaded yet)';
  return `
Project knowledge (reference documents the user uploaded in the AI Terminal's Project knowledge panel, e.g. the approved BRD):
- Do NOT read these documents by default or at the start of a task. Open one only when the user asks you to refer to / check / follow a document (by name, or e.g. "the BRD", "the spec", "the requirements"), or when the user's request explicitly depends on what it says.
- Read only the part you need: use the Read tool (PDFs with the pages parameter, images directly); for Word / Excel / PowerPoint files read the "text copy". Search a large text copy with Grep first.
- When you use a document, say which one (and the page / section) your answer is based on. If the documents and the app or test case disagree, point it out instead of silently picking one.
- They are read-only reference material: never edit, move or delete them, and never send their content outside this laptop.
- The list below is from when this session started; ${rel(indexFile(project))} is the current list if the user mentions a document that is not here.
${list}`.trim();
}
