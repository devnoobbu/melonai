import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { RUNTIME_DIR, workingDir } from './config';
import { qaHealth } from './runtime';

// The auto-fix session runs unattended, so it never waits for an approval: every tool request is answered at once by
// this policy. Allowed: reading, editing files under the run's project's tests/ (projects/<slug>/tests/), running ONE case of
// that project with Playwright, the type check and the read-only QA helpers. Everything else is refused and listed in the
// review report.

export interface Decision { allow: boolean; message: string }

const TEMP = (() => { try { return fs.realpathSync.native(os.tmpdir()); } catch { return os.tmpdir(); } })();
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'TodoWrite']);
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
// Plain commands only: no chaining, pipes, redirects or sub-shells, so an allowed prefix cannot carry anything else.
const SHELL_META = /[;&|`<>\r\n]|\$\(/;
/** The one Playwright command auto-fix may run: one case of the project, with that project's config. */
export const playwrightCommand = (project: string) => `npx playwright test --config projects/${project}/playwright.config.ts projects/${project}/tests/<file>.spec.ts -g "TC-123"`;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
const commands = (project: string): { re: RegExp; what: string }[] => [
  { re: new RegExp(`^npx playwright test --config projects/${esc(project)}/playwright\\.config\\.ts( projects/${esc(project)}/tests/[\\w./-]+\\.ts){1,2} (-g|--grep) ("[^"]*TC-\\d+[^"]*"|TC-\\d+)( --[\\w-]+(=[\\w.-]+)?)*$`), what: playwrightCommand(project) },
  { re: /^npx playwright test( tests\/[\w./-]+\.ts){1,2} (-g|--grep) ("[^"]*TC-\d+[^"]*"|TC-\d+)( --[\w-]+(=[\w.-]+)?)*$/, what: 'one case: npx playwright test tests/auth.setup.ts tests/<file>.spec.ts -g "TC-123|authenticate via PingOne"' },
  { re: /^npx tsc --noEmit( -p \.)?$/, what: 'npx tsc --noEmit -p .' },
  { re: /^node ai-terminal\/tools\/test-case\.cjs show TC-\d+$/, what: 'node ai-terminal/tools/test-case.cjs show TC-123' },
  { re: /^node ai-terminal\/tools\/test-data\.cjs( "[^"]*")?$/, what: 'node ai-terminal/tools/test-data.cjs' },
  { re: /^git (diff|status)( [\w./ -]*)?$/, what: 'git diff / git status' },
];

const rel = (p: string) => path.relative(workingDir(), path.resolve(workingDir(), p)).split(path.sep).join('/');
const inside = (p: string, dir: string) => { const r = path.relative(dir, path.resolve(workingDir(), p)); return !r.startsWith('..') && !path.isAbsolute(r); };

export async function decide(tool: string, input: any, edits: boolean, project = ''): Promise<Decision> {
  const testsDir = project ? `projects/${project}/tests/` : 'tests/';
  if (READ_TOOLS.has(tool)) {
    const p = input?.file_path ?? input?.path ?? input?.notebook_path;
    if (typeof p !== 'string' || inside(p, workingDir()) || inside(p, TEMP)) return { allow: true, message: '' };
    return { allow: false, message: 'Auto-fix may only read inside the project folder.' };
  }
  if (EDIT_TOOLS.has(tool)) {
    if (!edits) return { allow: false, message: 'This is a review only (auto-fix is off in Settings → Automation): describe the fix in "suggestion" instead.' };
    const p = input?.file_path ?? input?.notebook_path;
    const r = typeof p === 'string' ? rel(p) : '';
    if (r.startsWith(testsDir) && !r.startsWith(`${testsDir}.auth`)) return { allow: true, message: '' };
    return { allow: false, message: `Auto-fix may only change files under ${testsDir} (not ${r || 'this file'}). Report what would need to change instead.` };
  }
  if (SHELL_TOOLS.has(tool)) {
    const cmd = String(input?.command ?? '').trim().replace(/\\/g, '/');
    if (input?.run_in_background) return { allow: false, message: 'Auto-fix runs commands in the foreground only.' };
    // A "|" inside a plain double-quoted grep is harmless; quotes holding $ or ` are not stripped, so they are still caught.
    if (SHELL_META.test(cmd.replace(/"[^"$`]*"/g, '""')) || cmd.includes('..')) return { allow: false, message: 'Auto-fix runs plain commands only: no ;, &&, |, redirects (2>&1, >) or $(...).' };
    // With a project, only its own Playwright command; without one (older runs, the tests), the root tests/ command.
    const allowed = commands(project).filter((_c, i) => (project ? i !== 1 : i !== 0));
    const hit = allowed.find((c) => c.re.test(cmd));
    if (!hit) return { allow: false, message: `Command not allowed in auto-fix. Allowed: ${allowed.map((c) => c.what).join('; ')}.` };
    if (cmd.startsWith('npx playwright') && (await qaHealth()).activeRunId !== null) {
      return { allow: false, message: 'A dashboard run is in progress; Playwright cannot run next to it. Report the case as not verified.' };
    }
    return { allow: true, message: '' };
  }
  return { allow: false, message: `${tool} is not available to the auto-fix session.` };
}

// ---- snapshots of the files it changes, for an exact diff in the report (the repo may hold other uncommitted work) ----

const snapshots = new Map<string, Map<string, string | null>>(); // conversation -> repo path -> copy of the original (null = new file)

/** Called before an edit is allowed: keeps the file as it was the first time this session touches it. */
export function snapshot(convId: string, filePath: string) {
  const r = rel(filePath);
  const map = snapshots.get(convId) ?? new Map<string, string | null>();
  snapshots.set(convId, map);
  if (map.has(r)) return;
  const abs = path.resolve(workingDir(), r);
  if (!fs.existsSync(abs)) { map.set(r, null); return; }
  const dir = path.join(RUNTIME_DIR, `autofix-${convId}`);
  fs.mkdirSync(dir, { recursive: true });
  const copy = path.join(dir, `${map.size}.orig`);
  fs.copyFileSync(abs, copy);
  map.set(r, copy);
}

/** Unified diff of every file the session changed, against its snapshot. */
export function sessionDiff(convId: string): { files: string[]; diff: string } {
  const map = snapshots.get(convId) ?? new Map<string, string | null>();
  const empty = path.join(RUNTIME_DIR, 'autofix-empty.txt');
  fs.writeFileSync(empty, '');
  const out: string[] = [];
  const files: string[] = [];
  for (const [r, orig] of map) {
    const abs = path.resolve(workingDir(), r);
    const now = fs.existsSync(abs) ? abs : empty;
    const g = spawnSync('git', ['diff', '--no-index', '--no-color', '--', orig ?? empty, now], { cwd: workingDir(), encoding: 'utf8', windowsHide: true });
    const text = (g.stdout ?? '').split('\n').map((l) =>
      l.startsWith('diff --git') ? `diff --git a/${r} b/${r}` : l.startsWith('--- ') ? `--- ${orig ? `a/${r}` : '/dev/null'}` : l.startsWith('+++ ') ? `+++ b/${r}` : l).join('\n');
    if (text.trim()) { files.push(r); out.push(text.trimEnd()); }
  }
  return { files, diff: out.join('\n') };
}

export function dropSnapshots(convId: string) {
  snapshots.delete(convId);
  fs.rmSync(path.join(RUNTIME_DIR, `autofix-${convId}`), { recursive: true, force: true });
}
