import type { Reporter, TestCase, TestResult, TestStep } from '@playwright/test/reporter';

// Emits one line per finished test case so the dashboard server can track progress live.
// A skipped test counts as Blocked (not passed); its skip reason is stored as the comment.
// Only tests whose title starts with a test case ID (e.g. "TC-122 ..."), an E2E / Sanity scenario ID ("E2E-001 ...", "SAN-001 ...")
// or an access management case ID ("UAM-001 ...") are reported.
// Scenarios also report each stage as it ends: tests/e2e/framework/stage.ts attaches an "e2e-stage" JSON to the stage's
// step, sent here as STAGE (and once more at the end of the test, in case a step event was missed; the server upserts).
const ANSI = /\u001b\[[0-9;]*m/g;
const emit = (kind: string, payload: object) => process.stdout.write(`@@${kind}@@${JSON.stringify(payload)}\n`);
const caseId = (test: TestCase) => test.title.match(/^((?:TC|E2E|SAN|UAM)-\d+)\b/)?.[1];
const isScenario = (id: string) => /^(?:E2E|SAN)-/.test(id);
const STAGE = 'e2e-stage';

type Attachment = { name: string; body?: Buffer; contentType: string };
function emitStages(id: string, attachments: Attachment[]) {
  for (const a of attachments) {
    if (a.name !== STAGE || !a.body) continue;
    try { emit('STAGE', { ...JSON.parse(a.body.toString('utf8')), id }); } catch { /* not ours */ }
  }
}

export default class LiveReporter implements Reporter {
  onTestBegin(test: TestCase) {
    const id = caseId(test);
    if (id) emit('BEGIN', { id });
  }

  onStepEnd(test: TestCase, _result: TestResult, step: TestStep) {
    const id = caseId(test);
    if (id && isScenario(id)) emitStages(id, step.attachments ?? []);
  }

  onTestEnd(test: TestCase, result: TestResult) {
    const id = caseId(test);
    const skipReason = test.annotations.find((a) => a.type === 'skip')?.description;
    const error = result.error?.message?.replace(ANSI, '').slice(0, 4000) ?? (result.status === 'skipped' ? skipReason : undefined);
    const screenshot = result.attachments.find((a) => a.name === 'screenshot')?.path;
    const trace = result.attachments.find((a) => a.name === 'trace')?.path;
    if (id) {
      if (isScenario(id)) emitStages(id, result.attachments);
      const status = result.status === 'passed' ? 'Passed' : result.status === 'skipped' ? 'Blocked' : 'Failed';
      emit('END', { id, status, durationMs: result.duration, error, screenshot, trace });
    } else if (result.status !== 'passed' && result.status !== 'skipped') {
      emit('SETUP_ERROR', { title: test.title, error }); // e.g. login failed
    }
  }
}
