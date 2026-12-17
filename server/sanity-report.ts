import { BUCKETS, Bucket, Counts, Snapshot, SnapCase } from './test-report-store';
import { workbook } from './test-report';
import { sanity } from './sanity';
import { exportSettings } from './export-settings';
import * as project from './project';

// Sanity Test Report: the team's Test Report template filled from the Sanity tab instead of the test cases. One row per
// SAN scenario ("Module"), one test case per stage, with the latest run of each scenario. It is a one-off document: nothing
// is locked or saved in the Test Report history, so it can sit next to the sprint report of the same date. Sanity looks
// only (no data is created, every write request is blocked), and the report says so.

const pad = (n: number) => String(n).padStart(2, '0');
const dayOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const empty = () => Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Counts;
const bucketOf = (status: string): Bucket => (status === 'Passed' ? 'passed' : status === 'Failed' ? 'failed' : status === 'Not Run' ? 'notStarted' : 'blocked');
/** "Sign-in and navigation: every role signs in..." -> "SAN-001 Sign-in and navigation" */
const rowName = (id: string, title: string) => `${id} ${title.split(':')[0].trim()}`;

export async function buildSanityReport(opts: { date?: string; name?: string; environment?: string } = {}) {
  const today = dayOf(new Date());
  const reportDate = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.date)) ? String(opts.date) : today;
  const env = opts.environment || 'the live (production) server';
  const scenarios = (sanity.overview().scenarios as Record<string, any>[]).filter((s) => s.enabled && s.run_id && dayOf(new Date(s.run_at)) === reportDate);
  if (!scenarios.length) throw new Error(`No Sanity run on ${reportDate}.`);

  const cases: SnapCase[] = [];
  const modules = scenarios.map((s) => {
    const counts = empty();
    const module = rowName(s.id, s.title);
    for (const st of s.stages_result as { seq: number; name: string; status: string }[]) {
      const bucket = bucketOf(st.status);
      counts[bucket]++;
      cases.push({ id: `${s.id}-${pad(st.seq)}`, name: st.name, module, bucket });
    }
    return { module, counts };
  });
  const total = empty();
  for (const m of modules) for (const b of BUCKETS) total[b] += m.counts[b];
  const n = cases.length, passed = total.passed, bad = total.failed + total.blocked;
  const times = scenarios.map((s) => String(s.run_at)).sort();
  const reporter = exportSettings().executedBy || 'QA';
  const status = bad ? 'At Risk' : 'Completed';

  const summary = [
    'Detailed Summary of what was tested today:',
    `- Sanity check of ${env}, run on ${reportDate.slice(5, 7)}/${reportDate.slice(8)}/${reportDate.slice(2, 4)}: ${scenarios.length} sanity scenarios (${scenarios[0].id} to ${scenarios[scenarios.length - 1].id}), ${n} checks in total; ${passed} passed, ${total.failed} failed, ${total.blocked} blocked.`,
    `- Covered: ${modules.map((m) => m.module).join('; ')}.`,
    `- Overall: ${passed} of ${n} checks passed (${n ? ((passed / n) * 100).toFixed(1) : 0}%). ${bad ? `${total.failed} failed and ${total.blocked} blocked: see the details below.` : 'No defect was found in this run.'}`,
    '',
    'Next Steps:',
    bad ? '- Look into the failed and blocked checks, then rerun the sanity check.' : '- Repeat this sanity run after each deployment.',
  ].join('\n');

  const snap: Snapshot = {
    reportDate, periodFrom: times[0], periodTo: times[times.length - 1],
    scope: { groupIds: [], names: ['Sanity'] }, previous: null,
    cases, modules, total,
    executedInPeriod: cases.map((c) => ({ id: c.id, status: c.bucket === 'passed' ? 'Passed' : c.bucket === 'failed' ? 'Failed' : 'Blocked' })),
    firstRun: times[0], lastRun: times[times.length - 1], reporter,
    defects: [], allDefects: [], defectTotals: { total: 0, open: 0 },
    info: {
      projectName: project.projectName(), testLead: reporter, phase: 'Sanity Testing (live server)', status,
      plannedStart: '', plannedEnd: '', actualStart: times[0], actualEnd: status === 'Completed' ? times[times.length - 1] : '',
    },
    summary,
    bottlenecks: [{
      bottleneck: 'Saving and full transaction flows are not checked on the live server (no data may be created there).',
      impact: 'The sanity run shows that every screen opens and every field takes typing, but not that a record or transaction can still be saved, approved, printed and posted.',
      recommendation: 'Run the transaction flows on the Dev / test environment after each deployment; on the live server keep to the read-only sanity checks.',
    }],
    name: '',
  };
  const fileName = `${(opts.name || `${project.projectName()} Sanity Test Report ${reportDate}`).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\.xlsx$/i, '').trim()}.xlsx`;
  return { buffer: await workbook([snap]), fileName, scenarios: scenarios.length, checks: n, passed };
}
