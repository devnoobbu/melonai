/**
 * Images pasted or dropped into a chat message (screenshots of a bug, a layout to copy...). They are saved in
 * data/ai-terminal/attachments (git-ignored, never leaves the laptop) and the message tells the CLI their paths, so Claude
 * opens them with its Read tool (Codex with its image viewer). The chat keeps the ids to show thumbnails.
 */
import fs from 'node:fs';
import path from 'node:path';
import { AI_DIR, REPO_ROOT, newId } from './config';

export const ATTACH_DIR = path.join(AI_DIR, 'attachments');
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
export const IMAGE_EXT = Object.keys(MIME);

export interface Attachment { id: string; name: string; ext: string; size: number }

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const safeId = (id: string) => /^[A-Za-z0-9-]+$/.test(id) ? id : (() => { throw fail(400, 'Bad attachment id'); })();
const fileOf = (id: string, ext: string) => path.join(ATTACH_DIR, `${safeId(id)}.${ext}`);
// Repo-relative when the data folder is inside the repository (normal use), absolute otherwise.
const rel = (abs: string) => { const r = path.relative(REPO_ROOT, abs); return (r.startsWith('..') || path.isAbsolute(r) ? abs : r).split(path.sep).join('/'); };

/** The real type from the first bytes, so a renamed file cannot pass as an image. */
function sniff(buf: Buffer): string | null {
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

export function addImage(rawName: string, buf: Buffer): Attachment {
  if (!buf.length) throw fail(400, 'The image is empty');
  if (buf.length > MAX_IMAGE_BYTES) throw fail(413, `The image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
  const ext = sniff(buf);
  if (!ext) throw fail(415, 'Only PNG, JPEG, GIF and WebP images can be attached');
  fs.mkdirSync(ATTACH_DIR, { recursive: true });
  const a: Attachment = { id: newId(), name: path.basename(rawName || `image.${ext}`).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 120) || `image.${ext}`, ext, size: buf.length };
  fs.writeFileSync(fileOf(a.id, ext), buf);
  return a;
}

/** The saved file of an attachment (its extension is not known from the id alone). */
export function findImage(id: string): { file: string; mime: string } {
  safeId(id);
  for (const ext of ['png', 'jpg', 'gif', 'webp']) {
    const file = fileOf(id, ext);
    if (fs.existsSync(file)) return { file, mime: MIME[ext] };
  }
  throw fail(404, 'Image not found');
}

/** Validates the attachments sent with a message and returns what the chat stores (unknown ids are an error, not silently dropped). */
export function resolve(list: unknown): Attachment[] {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 10).map((a) => {
    const id = String(a?.id ?? '');
    const { file } = findImage(id);
    const name = String(a?.name ?? '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 120) || path.basename(file);
    return { id, name, ext: path.extname(file).slice(1), size: fs.statSync(file).size };
  });
}

/** Added to the text the CLI receives (not shown in the chat bubble). */
export function attachmentNote(list: { id: string }[] | undefined, viewer = 'the Read tool') {
  if (!list?.length) return '';
  const paths = list.map((a) => { try { return `- ${rel(findImage(a.id).file)}`; } catch { return null; } }).filter(Boolean);
  if (!paths.length) return '';
  return `\n\n<attached-images>The user attached ${paths.length === 1 ? 'an image' : `${paths.length} images`} to this message. Open ${paths.length === 1 ? 'it' : 'each one'} with ${viewer} before you answer:\n${paths.join('\n')}\n</attached-images>`;
}
