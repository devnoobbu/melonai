import fs from 'node:fs';
import path from 'node:path';
import { db, LATEST_RUN } from './db';
import { envValue, readEnvFile, setEnv, writeEnvFile } from './env';
import { describeFailure } from './failure-text';
import { timeline } from './history';
import { artifactsDir } from './runner';
import * as project from './project';

type Row = Record<string, any>;

const DEFAULT_MODEL = 'gpt-4o';
const ENDPOINT = 'https://api.openai.com/v1/chat/completions';

// ---- settings (stored in .env, see env.ts) ----

export function aiConfig() {
  return { apiKey: envValue('OPENAI_API_KEY'), model: envValue('OPENAI_MODEL') || DEFAULT_MODEL };
}

export function aiSettings() {
  const { apiKey, model } = aiConfig();
  return { configured: !!apiKey, keyHint: apiKey ? `…${apiKey.slice(-4)}` : '', model, defaultModel: DEFAULT_MODEL };
}

export function saveAiSettings(input: { apiKey?: string; model?: string }) {
  const clean = (s: unknown) => String(s ?? '').trim();
  const key = clean(input.apiKey);
  const model = clean(input.model);
  if (/[\r\n]/.test(key + model)) throw new Error('Values cannot contain line breaks');
  let content = readEnvFile();
  if (key) content = setEnv(content, 'OPENAI_API_KEY', key);
  if (input.model !== undefined) content = setEnv(content, 'OPENAI_MODEL', model);
  writeEnvFile(content);
}

export function clearAiKey() {
  writeEnvFile(setEnv(readEnvFile(), 'OPENAI_API_KEY', ''));
}

// ---- OpenAI call ----

export async function chat(messages: unknown[], opts: { json?: boolean; maxTokens?: number } = {}): Promise<string> {
  const { apiKey, model } = aiConfig();
  if (!apiKey) throw new Error('OpenAI API key is not set. Add OPENAI_API_KEY in Settings or in the .env file.');
  const payload = JSON.stringify({
    model,
    messages,
    max_completion_tokens: opts.maxTokens ?? 2000,
    ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
  });
  // Network drops (VPN, Wi-Fi), rate limits and OpenAI 5xx are retried a few times before giving up.
  for (let attempt = 1; ; attempt++) {
    const last = attempt === 3;
    let res: Response;
    try {
      res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: payload,
        signal: AbortSignal.timeout(90_000),
      });
    } catch (e) {
      if (!last) { await pause(attempt); continue; }
      const err = e as Error & { cause?: { code?: string; message?: string } };
      const why = err.name === 'TimeoutError' ? 'no answer within 90 s' : err.cause?.code || err.cause?.message || err.message;
      throw Object.assign(new Error(`Could not reach OpenAI (${why}) after ${attempt} tries. Check the network / VPN and try again.`), { status: 503 });
    }
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (!last && (res.status === 429 || res.status >= 500)) { await pause(attempt); continue; }
      const msg = body?.error?.message ?? res.statusText;
      throw Object.assign(new Error(`OpenAI error (${res.status}): ${msg}`), { status: res.status });
    }
    return String(body?.choices?.[0]?.message?.content ?? '');
  }
}

const pause = (attempt: number) => new Promise((r) => setTimeout(r, 1500 * attempt));

export async function testAiConnection() {
  const text = await chat([{ role: 'user', content: 'Reply with the single word: ok' }], { maxTokens: 200 });
  return { ok: true, model: aiConfig().model, reply: text.trim().slice(0, 40) };
}

// ---- bug / blocked reasoning ----

const SYSTEM = () => `You are a senior QA analyst helping a tester triage automated Playwright results for ${project.appLabel()}.
Decide whether a failing / blocked test case is a REAL PRODUCT BUG or BLOCKED (the test could not validly run or conclude).

Guidance:
- Bug: the application behaves differently from the expected result / requirement, and the steps and data were valid.
- Blocked: automation limitation (Flutter canvas, fields not in the accessibility tree, flaky or slow loads, "Could not load" errors), missing precondition or role account, missing/unusable test data, environment or permission problem, feature is a placeholder, or the case needs manual verification. Skipped tests count as Blocked.
- Use the case history: a case that failed once on a timeout and then passed is probably not a bug; the same assertion failing in every run likely is.
- Look at the screenshot when one is attached. Only state what you can support from the data given; if unsure, say "Needs review" and say what to check.
- Write plain language a developer can follow. No Playwright selectors or stack traces in tester-facing text.

Reply with ONE JSON object:
{
 "verdict": "Bug" | "Blocked" | "Needs review",
 "confidence": "High" | "Medium" | "Low",
 "reasoning": "2-5 sentences explaining the call",
 "evidence": ["short bullet", ...],
 "suggested_comment": "comment to store on the test case: for Blocked say exactly what blocks it and what is needed to unblock; for Bug a one-line summary",
 "ticket": null or { "title": "...", "description": "...", "steps": ["..."], "expected": "...", "actual": "..." }  (fill ONLY when verdict is Bug),
 "next_steps": ["what the tester should do next", ...]
}`;

export const clip = (s: unknown, n = 1500) => String(s ?? '').replace(/\u001b\[[0-9;]*m/g, '').trim().slice(0, n);

function screenshotDataUrl(rel: string | null): string | null {
  if (!rel) return null;
  try {
    const root = path.resolve(artifactsDir());
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return null;
    const buf = fs.readFileSync(file);
    if (buf.length > 4_000_000) return null;
    const mime = /\.jpe?g$/i.test(file) ? 'image/jpeg' : 'image/png';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch { return null; }
}

export async function analyseCase(caseId: string) {
  const tc = db.prepare('SELECT * FROM test_cases WHERE id = ?').get(caseId) as Row | undefined;
  if (!tc) throw Object.assign(new Error('Unknown test case'), { status: 404 });
  const last = db.prepare(`
    SELECT r.run_id, r.status, r.error, r.screenshot, o.status AS override_status, o.comment AS override_comment, o.run_id AS override_run
    FROM results r LEFT JOIN status_override o ON o.test_case_id = r.test_case_id
    WHERE r.test_case_id = ? AND r.run_id = ${LATEST_RUN('r.test_case_id')}`).get(caseId) as Row | undefined;
  if (!last) throw Object.assign(new Error('This test case has not been executed yet'), { status: 409 });

  const overridden = last.override_run === last.run_id;
  const history = timeline(caseId).slice(0, 25).reverse().map((t) => {
    const what = t.type === 'run' ? `run #${t.runId}: ${t.status}` : `${t.type}${t.kind ? ' ' + t.kind : ''}${t.status ? ' -> ' + t.status : ''}`;
    return `- ${t.at.slice(0, 16)} ${what}${t.detail ? ' | ' + clip(t.detail, 200).replace(/\s+/g, ' ') : ''}`;
  });

  const facts = [
    `Test case ${tc.id} - ${tc.name}`,
    `Module: ${tc.module} > ${tc.feature}   Priority: ${tc.priority}   Requirement: ${tc.requirement_ids || '-'}`,
    `Description: ${clip(tc.description, 800)}`,
    `Pre-conditions: ${clip(tc.preconditions, 500)}`,
    `Test data: ${clip(tc.test_data, 500)}`,
    `Steps:\n${clip(tc.steps, 1200)}`,
    `Expected result: ${clip(tc.expected, 800)}`,
    ``,
    `Latest automation result: ${last.status} (run #${last.run_id})`,
    `Plain-language failure: ${describeFailure(last.error).observed}`,
    `Raw automation message: ${clip(last.error, 1500) || '(none)'}`,
    overridden
      ? `Tester corrected the result to ${last.override_status}. Tester comment: ${clip(last.override_comment, 600) || '(none)'}`
      : `Tester comment: ${clip(last.override_comment, 600) || '(none)'}`,
    ``,
    `Case history (oldest first):\n${history.join('\n') || '(none)'}`,
  ].join('\n');

  const image = screenshotDataUrl(last.screenshot);
  const ask = (withImage: boolean) => chat([
    { role: 'system', content: SYSTEM() },
    { role: 'user', content: withImage && image ? [{ type: 'text', text: facts }, { type: 'image_url', image_url: { url: image } }] : facts },
  ], { json: true, maxTokens: 2500 });

  let raw: string;
  let usedScreenshot = !!image;
  try {
    raw = await ask(true);
  } catch (e) {
    if (!image || (e as any).status !== 400) throw e;
    usedScreenshot = false; // the chosen model may not accept images
    raw = await ask(false);
  }
  let parsed: Row;
  try { parsed = JSON.parse(raw); } catch { throw new Error('The AI returned an unreadable answer. Try again.'); }
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x)) : []);
  const t = parsed.ticket && typeof parsed.ticket === 'object' ? parsed.ticket : null;
  return {
    model: aiConfig().model,
    usedScreenshot,
    verdict: ['Bug', 'Blocked', 'Needs review'].includes(parsed.verdict) ? parsed.verdict : 'Needs review',
    confidence: String(parsed.confidence ?? ''),
    reasoning: String(parsed.reasoning ?? ''),
    evidence: list(parsed.evidence),
    suggestedComment: String(parsed.suggested_comment ?? ''),
    ticket: t ? { title: String(t.title ?? ''), description: String(t.description ?? ''), steps: list(t.steps), expected: String(t.expected ?? ''), actual: String(t.actual ?? '') } : null,
    nextSteps: list(parsed.next_steps),
  };
}
