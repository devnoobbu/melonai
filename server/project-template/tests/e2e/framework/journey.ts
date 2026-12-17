import fs from 'node:fs';
import path from 'node:path';
import { test, TestInfo } from '@playwright/test';
import { KnownIssue, knownIssueText } from './known-issues';

// One E2E scenario = one Playwright test made of stages (business steps). A stage runs its body; inside it, checks are
// verified one by one and a failing check does NOT stop the stage or the journey:
//   Passed      every check of the stage passed
//   Known bug   a check failed that is tagged with a known bug (known-issues.ts)
//   Failed      a check failed that is not a known bug, or the stage itself broke
//   Blocked     the stage could not be done (missing feature / account: blocked() from helpers/blocked.ts)
//   Skipped     not run: an earlier stage it depends on failed or was blocked
// A stage that breaks (its own steps throw, e.g. the transaction cannot be saved) stops the journey when it is critical
// (default): the later stages are recorded as Skipped. A stage that breaks on a known bug (stage option knownIssue) is
// Known bug and does NOT stop the journey: later stages run, and one that needs what it did not make is Skipped through
// Stage.need(). Every stage is reported live to the dashboard (E2E tab) through an
// "e2e-stage" attachment (reporters/live-reporter.ts). finish() ends the test: Failed when any check or stage failed or
// hit a known bug (the summary lists them), Blocked when a blocker stopped it, else Passed.

export type StageStatus = 'Passed' | 'Failed' | 'Known bug' | 'Blocked' | 'Skipped';
export interface CheckResult { name: string; status: StageStatus; detail?: string; knownIssue?: string }
interface StageRecord { seq: number; name: string; status: StageStatus; detail: string; knownIssue: string; checks: CheckResult[]; durationMs: number }

const ANSI = /\u001b\[[0-9;]*m/g;
/** The useful part of an error: its message without colours and Playwright's call log. */
export const shortError = (e: unknown) => String((e as Error)?.message ?? e).replace(ANSI, '').split(/\nCall log:|\n\s+at /)[0].trim().slice(0, 1200);

/** Thrown by Stage.need(): the stage cannot run because an earlier stage did not produce what it needs. */
class NotReady extends Error {}

export class Stage {
  readonly checks: CheckResult[] = [];
  notes: string[] = [];
  constructor(readonly journey: Journey, readonly name: string) {}

  /**
   * Verifies one expectation. A failure is recorded (Failed, or Known bug when tagged) and the stage goes on. A tagged
   * check that passes is recorded with a note that the known bug did not reproduce.
   */
  async check(name: string, fn: () => unknown | Promise<unknown>, opts: { knownIssue?: KnownIssue } = {}): Promise<boolean> {
    try {
      await fn();
      this.checks.push({ name, status: 'Passed', ...(opts.knownIssue ? { knownIssue: opts.knownIssue, detail: `Known issue ${opts.knownIssue} did not reproduce: fixed?` } : {}) });
      return true;
    } catch (e) {
      if (this.journey.wasSkipped()) throw e; // blocked() inside a check blocks the whole stage
      const detail = shortError(e);
      this.checks.push({ name, status: opts.knownIssue ? 'Known bug' : 'Failed', detail: opts.knownIssue ? `${knownIssueText(opts.knownIssue)}\n${detail}` : detail, knownIssue: opts.knownIssue });
      return false;
    }
  }

  /** A line shown under the stage (e.g. the reference no. made). */
  note(text: string) { this.notes.push(text); }

  /** Stops this stage (Skipped, the journey goes on) when a value an earlier stage should have made is missing. */
  need<T>(value: T | undefined | null | '', what: string): T {
    if (value === undefined || value === null || value === '') throw new NotReady(`Needs ${what}, which an earlier stage did not produce`);
    return value as T;
  }
}

export class Journey {
  private seq = 0;
  private stages: StageRecord[] = [];
  private stoppedBy: { seq: number; name: string; status: StageStatus; reason: string } | null = null;
  /** Stages that broke on a tagged known bug (the journey went on): named in the reason of a later stage that is Skipped. */
  private knownBreaks: string[] = [];
  /** Values the stages hand on to each other (record codes, references, order numbers...), saved for inspection. */
  readonly state: Record<string, unknown> = {};

  constructor(readonly testInfo: TestInfo, readonly id: string) {}

  wasSkipped() { return this.testInfo.expectedStatus === 'skipped'; }
  get stopped() { return !!this.stoppedBy; }

  /** Runs one stage (see the header). Returns the body's value, or undefined when it did not complete. */
  async stage<T>(name: string, body: (s: Stage) => Promise<T>, opts: { critical?: boolean; knownIssue?: KnownIssue } = {}): Promise<T | undefined> {
    const seq = ++this.seq;
    const started = Date.now();
    const s = new Stage(this, name);
    let result: T | undefined;
    let status: StageStatus = 'Passed';
    let detail = '';
    await test.step(`Stage ${seq}: ${name}`, async () => {
      if (this.stoppedBy) {
        status = 'Skipped';
        detail = `Not run: stage ${this.stoppedBy.seq} (${this.stoppedBy.name}) ${this.stoppedBy.status === 'Blocked' ? 'was blocked' : 'failed'}`;
      } else {
        try {
          result = await body(s);
          status = s.checks.some((c) => c.status === 'Failed') ? 'Failed' : s.checks.some((c) => c.status === 'Known bug') ? 'Known bug' : 'Passed';
        } catch (e) {
          if (e instanceof NotReady) {
            status = 'Skipped';
            detail = [e.message, ...this.knownBreaks.map((b) => `(${b})`)].join(' ');
          } else if (this.wasSkipped()) {
            status = 'Blocked';
            detail = this.skipReason();
            this.stoppedBy = { seq, name, status, reason: detail };
          } else {
            status = opts.knownIssue ? 'Known bug' : 'Failed';
            detail = (opts.knownIssue ? `${knownIssueText(opts.knownIssue)}\n` : '') + shortError(e);
            // A stage broken by a known bug does not stop the journey: the later stages run, and those that need what it
            // did not make stop themselves through Stage.need() (Skipped, with this stage named as the cause).
            if (opts.knownIssue) this.knownBreaks.push(`stage ${seq} (${name}) hit known bug ${opts.knownIssue}`);
            else if (opts.critical !== false) this.stoppedBy = { seq, name, status, reason: detail };
            await this.testInfo.attach(`stage-${seq}-failure.png`, { body: await this.screenshot(), contentType: 'image/png' }).catch(() => undefined);
          }
        }
      }
      const rec: StageRecord = {
        seq, name, status, detail: [detail, ...s.notes].filter(Boolean).join('\n'),
        knownIssue: opts.knownIssue && status === 'Known bug' ? opts.knownIssue : (s.checks.find((c) => c.status === 'Known bug')?.knownIssue ?? ''),
        checks: s.checks, durationMs: Date.now() - started,
      };
      this.stages.push(rec);
      console.log(`[${this.id}] stage ${seq} ${name}: ${status}${rec.detail ? ` - ${rec.detail.split('\n')[0]}` : ''}`);
      await this.testInfo.attach('e2e-stage', { body: JSON.stringify(rec), contentType: 'application/json' });
      this.save();
    });
    return status === 'Passed' || status === 'Known bug' || status === 'Failed' ? result : undefined;
  }

  /** Ends the scenario: throws the summary when something failed, blocks it when a blocker stopped it. */
  finish() {
    this.save();
    const bad = this.stages.flatMap((st) => {
      const checks = st.checks.filter((c) => c.status === 'Failed' || c.status === 'Known bug').map((c) => `  - stage ${st.seq} ${st.name} › ${c.name}: ${c.status}${c.knownIssue ? ` (${c.knownIssue})` : ''}${c.detail ? ` - ${c.detail.split('\n').slice(-1)[0].slice(0, 200)}` : ''}`);
      if ((st.status === 'Failed' || st.status === 'Known bug') && !checks.length) checks.push(`  - stage ${st.seq} ${st.name}: ${st.status}${st.knownIssue ? ` (${st.knownIssue})` : ''} - ${st.detail.split('\n').slice(-1)[0].slice(0, 300)}`);
      return checks;
    });
    const count = (s: StageStatus) => this.stages.filter((st) => st.status === s).length;
    const head = `${this.stages.length} stages: ${count('Passed')} passed, ${count('Known bug')} known bug, ${count('Failed')} failed, ${count('Blocked')} blocked, ${count('Skipped')} skipped`;
    if (bad.length) {
      const newOnes = bad.filter((l) => !/Known bug/.test(l)).length;
      throw new Error(`${newOnes ? `${newOnes} new failure(s)` : 'Only known bugs'} - ${head}\n${bad.join('\n')}`);
    }
    if (this.stoppedBy?.status === 'Blocked') test.skip(true, `${head}. Blocked at stage ${this.stoppedBy.seq} (${this.stoppedBy.name}): ${this.stoppedBy.reason}`);
  }

  private skipReason() {
    return [...this.testInfo.annotations].reverse().find((a) => a.type === 'skip')?.description ?? 'Blocked';
  }

  private screenshot() {
    // The last page any stage used: the specs set it so a broken stage gets a picture.
    return (this.state.__page as { screenshot: () => Promise<Buffer> } | undefined)?.screenshot() ?? Promise.reject(new Error('no page'));
  }

  /** The state (references, codes) goes to .auth/e2e/<id>.json (Sanity: .auth/sanity/) so the tester can look the data up in the app. */
  private save() {
    const { __page, ...state } = this.state;
    void __page;
    const file = path.join('.auth', this.id.startsWith('SAN-') ? 'sanity' : 'e2e', `${this.id}.json`);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ scenario: this.id, updated: new Date().toISOString(), state, stages: this.stages.map(({ checks, ...st }) => ({ ...st, checks: checks.length })) }, null, 2));
    } catch { /* inspection copy only */ }
  }
}
