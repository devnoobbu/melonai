import fs from 'node:fs';
import path from 'node:path';

// Melon QA holds several projects. Each one is a folder projects/<slug>/ with its own .env (the application under test),
// playwright.config.ts, tests/ and data/ (its dashboard database, run screenshots, exports, AI Terminal chats). The
// platform code (dashboard/, server/, ai-terminal/) is shared. A new project starts from server/project-template.

export const REPO_ROOT = path.resolve(__dirname, '..');
export const PROJECTS_DIR = path.join(REPO_ROOT, 'projects');
const TEMPLATE_DIR = path.join(__dirname, 'project-template');
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

export interface Project { slug: string; name: string; description: string; createdAt: string }

export class ProjectError extends Error { constructor(public status: number, message: string) { super(message); } }

export const isSlug = (s: unknown): s is string => typeof s === 'string' && SLUG.test(s);
export const projectDir = (slug: string) => path.join(PROJECTS_DIR, slug);
export const projectDataDir = (slug: string) => path.join(projectDir(slug), 'data');

function readProject(slug: string): Project | null {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(projectDir(slug), 'project.json'), 'utf8'));
    return { slug, name: String(p.name || slug), description: String(p.description ?? ''), createdAt: String(p.createdAt ?? '') };
  } catch { return null; }
}

export function listProjects(): Project[] {
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(PROJECTS_DIR).filter(isSlug); } catch { /* no projects yet */ }
  return dirs.map(readProject).filter((p): p is Project => !!p).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name));
}

export const projectExists = (slug: string) => isSlug(slug) && !!readProject(slug);

export function getProject(slug: string): Project {
  const p = isSlug(slug) ? readProject(slug) : null;
  if (!p) throw new ProjectError(404, `Project "${slug}" not found`);
  return p;
}

function slugFor(name: string): string {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'project';
  let slug = base;
  for (let n = 2; fs.existsSync(projectDir(slug)); n++) slug = `${base}-${n}`;
  return slug;
}

function copyDir(from: string, to: string) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name);
    if (e.isDirectory()) copyDir(src, path.join(to, e.name));
    else fs.copyFileSync(src, path.join(to, e.name));
  }
}

/** A new, empty project: its folder from the template, its own .env, and no test cases, runs or chats yet. */
export function createProject(input: { name?: unknown; description?: unknown }): Project {
  const name = String(input.name ?? '').replace(/\s+/g, ' ').trim();
  const description = String(input.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!name) throw new ProjectError(400, 'Enter a project name');
  if (name.length > 60) throw new ProjectError(400, 'The project name can be at most 60 characters');
  if (listProjects().some((p) => p.name.toLowerCase() === name.toLowerCase())) throw new ProjectError(409, `A project named "${name}" already exists`);

  const slug = slugFor(name);
  const dir = projectDir(slug);
  copyDir(TEMPLATE_DIR, dir);
  for (const sub of ['tests/sanity', 'tests/uam', 'data']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  // The template's .env becomes this project's (git-ignored) .env, named after the project.
  const envTemplate = path.join(dir, 'env.template');
  const env = fs.readFileSync(envTemplate, 'utf8').replace(/^APP_NAME=$/m, `APP_NAME=${name}`).replace(/^APP_DESCRIPTION=$/m, `APP_DESCRIPTION=${description}`);
  fs.writeFileSync(path.join(dir, '.env'), env);
  fs.renameSync(envTemplate, path.join(dir, '.env.example'));
  const readme = path.join(dir, 'README.md');
  fs.writeFileSync(readme, fs.readFileSync(readme, 'utf8').replace('{{name}}', name));
  const project: Project = { slug, name, description, createdAt: new Date().toISOString() };
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ name, description, createdAt: project.createdAt }, null, 2) + '\n');
  return project;
}

export function updateProject(slug: string, patch: { name?: unknown; description?: unknown }): Project {
  const p = getProject(slug);
  const name = patch.name === undefined ? p.name : String(patch.name).replace(/\s+/g, ' ').trim();
  if (!name) throw new ProjectError(400, 'Enter a project name');
  if (name.length > 60) throw new ProjectError(400, 'The project name can be at most 60 characters');
  if (listProjects().some((o) => o.slug !== slug && o.name.toLowerCase() === name.toLowerCase())) throw new ProjectError(409, `A project named "${name}" already exists`);
  const description = patch.description === undefined ? p.description : String(patch.description).replace(/\s+/g, ' ').trim().slice(0, 300);
  fs.writeFileSync(path.join(projectDir(slug), 'project.json'), JSON.stringify({ name, description, createdAt: p.createdAt }, null, 2) + '\n');
  return { ...p, name, description };
}

/** One value of a project's .env ('' when not set). */
export function projectEnv(slug: string, key: string): string {
  try {
    const v = fs.readFileSync(path.join(projectDir(slug), '.env'), 'utf8').match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1] ?? '';
    return v.trim().replace(/^(['"])(.*)\1$/, '$2');
  } catch { return ''; }
}

/** A project's .env as key/value pairs (for the processes started for it, e.g. Playwright). */
export function projectEnvAll(slug: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const line of fs.readFileSync(path.join(projectDir(slug), '.env'), 'utf8').split(/\r?\n/)) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
      if (m) out[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch { /* no .env */ }
  return out;
}
