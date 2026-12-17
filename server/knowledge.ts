import fs from 'node:fs';
import path from 'node:path';

import { currentProject } from './db';
import { projectDataDir } from './projects';

// The documents uploaded in AI Terminal → Project knowledge (the team's templates live there), per project.
const REPO_ROOT = path.resolve(__dirname, '..');
/** The current project's AI Terminal folder (its chats and Project knowledge). */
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
