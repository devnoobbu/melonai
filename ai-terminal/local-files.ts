/**
 * Local files named in a chat reply (screenshots, PDFs, logs...) opened from the chat in a new browser tab.
 * Read-only, token-protected like every endpoint, and limited to the project and the temp folder and to file types a
 * browser shows safely (no HTML/SVG: they would run as the dashboard's origin from a blob URL).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT, workingDir } from './config';

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/plain; charset=utf-8', json: 'text/plain; charset=utf-8',
};
export const MAX_OPEN_BYTES = 50 * 1024 * 1024;

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

// Real paths on both sides, so a short (8.3) or differently spelled temp folder still matches.
const real = (p: string) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const tempDirs = () => [os.tmpdir(), process.env.TEMP, process.env.TMP, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Temp')].filter(Boolean) as string[];
const roots = () => [...new Set([workingDir(), REPO_ROOT, ...tempDirs()].map((r) => real(r).toLowerCase()))];
const inside = (abs: string) => { const a = abs.toLowerCase(); return roots().some((r) => a === r || a.startsWith(r + path.sep)); };

/** An absolute path, or one relative to the project; returns the real file and its content type. */
export function openable(raw: string): { file: string; mime: string; name: string } {
  if (!raw) throw fail(400, 'No path given');
  const abs = path.resolve(workingDir(), raw.trim());
  let file: string;
  try { file = fs.realpathSync.native(abs); } catch { throw fail(404, `File not found: ${raw}`); }
  if (!inside(file)) throw fail(403, 'Only files in the project or the temp folder can be opened from the chat');
  const mime = MIME[path.extname(file).slice(1).toLowerCase()];
  if (!mime) throw fail(415, 'This file type cannot be opened in the browser');
  const st = fs.statSync(file);
  if (!st.isFile()) throw fail(400, 'Not a file');
  if (st.size > MAX_OPEN_BYTES) throw fail(413, 'The file is too large to open in the browser');
  return { file, mime, name: path.basename(file) };
}
