import { QA_PORT, getConfig, projectSlugs } from './config';
import * as store from './store';
import { Conversation } from './store';
import { SessionManager } from './session';
import { sessionDiff, dropSnapshots, playwrightCommand } from './auto-fix-policy';

// Auto-review / auto-fix of failed runs (Settings → Automation). The QA API decides which run is next and keeps the
// report; this watcher starts one unattended Claude session per run, enforces the time limit and posts the report back.

const QA = `http://127.0.0.1:${QA_PORT}`;
const POLL_MS = 20_000;

interface NextReview {
  project: string;            // the Melon QA project of the run (set by the watcher)
  runId: number; autofix: boolean;
  settings: { maxMinutes: number; maxAttempts: number; model: string };
  cases: { id: string; status: string; error: string | null; screenshot: string | null; name: string | null; module: string | null; feature: string | null; flips?: number; trace?: string | null }[];
}

async function qa<T>(project: string, method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'x-melon-project': project, ...(body ? { 'content-type': 'application/json' } : {}) };
  const r = await fetch(QA + url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? r.statusText);
  return j as T;
}


function systemText(n: NextReview) {
  const { maxAttempts, maxMinutes } = n.settings;
  const COMMAND = playwrightCommand(n.project);
  const dir = `projects/${n.project}`;
  return `# Auto-review of failed automation run #${n.runId} (unattended)
Nobody is watching this session and nobody can answer questions or approve anything. Every tool request is answered at once
by a fixed policy; anything outside it is refused (and listed in the report). Do not ask; work within the policy.

For EVERY failed case listed in the message, decide one verdict:
- "app-bug": the app under test does not do what the test case's expected result says. Leave the test alone.
- "automation-fixed" / "automation-not-fixed": the test itself is wrong: a selector or locator that no longer matches, a value
  read from the wrong field, a page that moved to another sidebar menu, a missing wait, outdated test data.
- "environment": the app's sign-in, network, backend errors or slow data: not the case itself.
- "unsure": you could not tell. Say what a person should check.

How to investigate: the error and screenshot (Read the PNG), the spec and its page objects (${dir}/tests/pages, ${dir}/tests/helpers),
the case text (node ai-terminal/tools/test-case.cjs show TC-123) and the quirks in ${dir}/README.md. When you run a case,
Playwright writes error-context.md (a snapshot of the page) under ${dir}/test-results/; use it to find the element the test should use.

${n.autofix ? `Fixing automation issues:
- Change only files under ${dir}/tests/ (specs, page objects, helpers). Make the smallest change that makes the test follow the
  case's steps; prefer fixing the page object so every case that uses it benefits.
- NEVER weaken or remove an assertion, change an expected value to what the app shows, turn a failure into a skip or blocked,
  loosen a check until it passes, or edit the test case text. If the app is wrong, it is an "app-bug".
- At most ${maxAttempts} fix attempt(s) per case. After a fix, verify it with exactly one command of this form:
  ${COMMAND}
  If you changed TypeScript, run "npx tsc --noEmit -p ." once at the end.` : `This is a REVIEW ONLY: you may not change files. For an automation issue use "automation-not-fixed" and put the exact
fix (file, old locator -> new locator) in "suggestion". You may still run a case to look at the page:
  ${COMMAND}`}

Allowed commands (plain, one at a time: no ;, &&, |, 2>&1, > or background runs): the Playwright command above,
npx tsc --noEmit -p ., node ai-terminal/tools/test-case.cjs show TC-123, node ai-terminal/tools/test-data.cjs, git diff, git status.
Never print secrets from a .env. Time limit: ${maxMinutes} minutes; go case by case so the report has what you found.

End with a short plain-text summary, then exactly one fenced json block (the dashboard reads it):
\`\`\`json
{"summary": "one paragraph", "cases": [{"id": "TC-123", "verdict": "automation-fixed", "reason": "why", "evidence": "what showed it",
 "fix": "what you changed (empty if nothing)", "verified": "passed | failed | not run", "suggestion": "what a person should do next"}]}
\`\`\``;
}

function promptText(n: NextReview, log: string) {
  const cases = n.cases.map((c) => [
    `## ${c.id} — ${c.name ?? ''} (${c.module ?? ''} › ${c.feature ?? ''})`,
    `Result: ${c.status}`,
    c.error ? `Error:\n${c.error.slice(0, 2500)}` : 'Error: (none recorded)',
    c.screenshot ? `Screenshot: projects/${n.project}/data/artifacts/${c.screenshot}` : 'Screenshot: none',
    c.trace ? `Playwright trace: projects/${n.project}/data/artifacts/${c.trace}` : '',
    (c.flips ?? 0) >= 2 ? `History: FLAKY, passed and failed in turn ${c.flips} times in its last 10 runs. Look for an automation or environment cause (timing, waits, data, sign-in) before calling it an app bug.` : '',
  ].filter(Boolean).join('\n')).join('\n\n');
  return `Review the ${n.cases.length} failed case(s) of dashboard run #${n.runId}${n.autofix ? ' and fix the automation issues' : ''}.\n\n${cases}\n\n## End of the run log\n\`\`\`\n${log.slice(-4000)}\n\`\`\``;
}

/** The last fenced json block of the reply (or a bare JSON object). */
function parseReport(text: string): { summary?: string; cases?: unknown[] } | null {
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]);
  for (const b of [...blocks.reverse(), text]) {
    try { const j = JSON.parse(b.trim()); if (j && typeof j === 'object' && Array.isArray(j.cases)) return j; } catch { /* next */ }
  }
  return null;
}

type Notify = (n: { level: string; title: string; body: string }) => unknown;

export function startAutoReviewWatcher(sessions: SessionManager, emit: (type: string, payload: Record<string, unknown>) => void, notify: Notify) {
  let active: { conv: Conversation; project: string; runId: number; deadline: NodeJS.Timeout; timedOut: boolean } | null = null;
  let busy = false;

  async function begin(n: NextReview) {
    const label = n.autofix ? 'Auto-fix' : 'Auto-review';
    const conv = store.create({
      engine: 'claude', model: n.settings.model || getConfig().defaultModel, mode: 'qa', permissionMode: 'default', title: `${label} – run #${n.runId}`,
      auto: { kind: 'auto-fix', label, system: systemText(n), tools: 'autofix', edits: n.autofix, runId: n.runId }, project: n.project,
    });
    try {
      await qa(n.project, 'POST', `/api/auto-review/${n.runId}/start`, { convId: conv.id, autofix: n.autofix });
    } catch (e) {
      store.remove(conv.id);
      throw e;
    }
    emit('conv.updated', { conv: store.meta(conv) });
    const run = await qa<{ log: string }>(n.project, 'GET', `/api/runs/${n.runId}`).catch(() => ({ log: '' }));
    const deadline = setTimeout(() => {
      if (!active || active.conv.id !== conv.id) return;
      active.timedOut = true;
      sessions.peek(conv.id)?.interrupt().catch(() => {});
    }, n.settings.maxMinutes * 60_000);
    active = { conv, project: n.project, runId: n.runId, deadline, timedOut: false };
    try {
      sessions.get(conv).send(promptText(n, run.log ?? ''));
    } catch (e) {
      await finish(`Claude Code could not start: ${(e as Error).message}`);
    }
  }

  /** Collects the reply, the diff and the refused requests, and hands them to the QA API. */
  async function finish(startError?: string) {
    if (!active) return;
    const { conv, project, runId, deadline, timedOut } = active;
    clearTimeout(deadline);
    const items = conv.items;
    const result = [...items].reverse().find((i) => i.kind === 'result') as Extract<store.Item, { kind: 'result' }> | undefined;
    const reply = [...items].reverse().find((i) => i.kind === 'assistant') as { text: string } | undefined;
    const report = parseReport(reply?.text ?? '');
    const { files, diff } = sessionDiff(conv.id);
    const denied = items.filter((i) => i.kind === 'permission' && i.status === 'rejected').map((i: any) => ({
      tool: i.toolName, detail: `${i.input?.command ?? i.input?.file_path ?? ''} — ${i.reason}`.trim(),
    }));
    const error = startError ?? (timedOut ? `Stopped at the time limit; the report has what was found until then.` : !result ? 'Claude Code stopped before it finished.' : !result.ok ? (result.text ?? 'Claude Code reported an error') : !report ? 'The reply had no readable report (json block); see the Melon Chat conversation.' : null);
    const ok = !!report && !startError;
    const body = { ok, summary: report?.summary ?? (reply?.text ?? '').slice(0, 4000), cases: report?.cases ?? [], changedFiles: files, diff, denied, costUsd: conv.costUsd, error };
    active = null;
    try {
      await qa(project, 'POST', `/api/auto-review/${runId}/finish`, body);
    } catch (e) {
      notify({ level: 'error', title: `Auto-review of run #${runId}: report not saved`, body: (e as Error).message });
    }
    dropSnapshots(conv.id);
    const cases = (report?.cases ?? []) as { verdict?: string }[];
    const count = (v: string) => cases.filter((c) => c.verdict === v).length;
    const line = report
      ? `${count('automation-fixed')} fixed, ${count('automation-not-fixed')} automation issue(s) not fixed, ${count('app-bug')} app bug(s), ${count('environment')} environment, ${count('unsure')} unsure. ${files.length ? `Changed: ${files.join(', ')}.` : 'No files changed.'}`
      : error ?? '';
    const s = sessions.peek(conv.id);
    s?.notice(ok ? 'success' : 'warning', ok ? 'Auto-review finished' : 'Auto-review ended with problems', `${line}${error && report ? `\n\n${error}` : ''}\n\nThe full report is in Run history → run #${runId}.`);
    notify({ level: ok ? 'success' : 'warning', title: `Auto-review of run #${runId} ${ok ? 'finished' : 'ended with problems'}`, body: `${line}\n\nSee Run history → run #${runId}.` });
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      if (active) {
        const s = sessions.peek(active.conv.id);
        const ended = !s || (s.status === 'idle' && !s.proc);
        const settled = active.conv.items.some((i) => i.kind === 'result') || active.conv.items.some((i) => i.kind === 'notice' && i.level === 'error');
        if (ended && (settled || active.timedOut)) await finish();
        return;
      }
      // Every project has its own runs: the first one with a run waiting for review goes next.
      let next: NextReview | null = null;
      for (const project of projectSlugs()) {
        const n = await qa<Omit<NextReview, 'project'> | null>(project, 'GET', '/api/auto-review/next').catch(() => null);
        if (n?.runId) { next = { ...n, project }; break; }
      }
      if (next?.runId) await begin(next).catch((e) => notify({ level: 'error', title: `Auto-review of run #${next.runId} could not start`, body: (e as Error).message }));
    } finally { busy = false; }
  }

  const timer = setInterval(() => { tick().catch(() => {}); }, POLL_MS);
  timer.unref();
  return { activeConvId: () => active?.conv.id ?? null };
}
