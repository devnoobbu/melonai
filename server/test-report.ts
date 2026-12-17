import fs from 'node:fs';
import JSZip from 'jszip';
import { db, LATEST_RUN } from './db';
import { latestCases, rawCodesOf, aliasOf } from './story-refs';
import { groupsForExport, groupIdsByCase, joinNames } from './groups';
import { getIssue, boardBugs, JiraIssue } from './jira';
import { bugsWithSprint, isCancelled } from './defect-tracker-export';
import { exportSettings } from './export-settings';
import { newestKnowledgeXlsx } from './knowledge';
import { idRanges } from './rtm';
import { clip } from './failure-text';
import {
  BUCKETS, Bucket, Counts, executedOf, Snapshot, SnapCase, SnapDefect, Change, CHANGE_LABEL, BUCKET_LABEL, Bottleneck,
  diffCases, lastReport, reportOn, getReport,insertReport, insertCorrection, insertDateCorrection, dateCorrections, insertDefectAddition, defectAdditions,
} from './test-report-store';
import * as project from './project';

// Test Execution Report (Export results -> Test Report). The team's "Test Report Template" .xlsx (newest in Melon Chat ->
// Project knowledge) is the template: the project information and the Executive Summary come from the dialog, the rest is
// counted from the dashboard (the cases in the chosen groups, or all of them) with their latest result:
//   Test Execution Summary  one row per Jira ticket (its story title; module when a case has none; the column header
//                           stays "Module"): # of Test Cases, Executed, Not Started / Passed / Failed / Blocked /
//                           In Progress / Retest / Deferred, Executed = Passed + Failed + Retest, a Total row and the rates
//                           as live formulas.
//   Defect Summary          one row per Jira ticket linked to a bug of these cases (unlinked bugs and reclassified
//                           "not a bug" left out), with the ticket's summary, status and assignee when Jira answers.
//                           Open tickets always; a closed one only in the report of the period it closed in.
//   Bottlenecks             from the dialog (drafts: open blockers grouped by reason, modules with open defects).
// The template's rows 1-13 are kept in place; rows 14+ are rebuilt from its own row styles, so the tables can grow.
// The template is 9 columns wide (A-I); the "# of Test Cases" column makes the sheet 10 (A-J): every section is widened
// by one column, the new I copies the look of H and J the look of the template's I (the right edge).
//
// Daily reports: a report covers the period since the previous locked report (see test-report-store.ts). "Generate & lock"
// saves the snapshot (one per date); the History keeps every report and downloads one sheet (workbook) at a time.

type Row = Record<string, any>;
export class ReportError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export const TEMPLATE_NAME = /test\s*(execution\s*)?report/i;
const STATUSES = ['At Risk', 'Completed', 'Delayed', 'Not Started']; // the template's Testing Status dropdown
const COLS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
/** The template column whose style a sheet column takes (the sheet is one column wider than the template). */
const TPL_COL: Record<string, string> = { I: 'H', J: 'I' };
const tplCol = (c: string) => TPL_COL[c] ?? c;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pad = (n: number) => String(n).padStart(2, '0');
const dayOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; // local day
const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
/** "2026-10-18" or an ISO time -> "10/18/26" (the template's MM/DD/YY), in local time. */
function mdy(v: string | null | undefined) {
  if (!v) return '';
  const d = isDay(v) ? new Date(`${v}T00:00:00`) : new Date(v);
  return Number.isNaN(d.getTime()) ? '' : `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${String(d.getFullYear()).slice(2)}`;
}
/** ISO time -> "10/18/26 5:00 PM", local. */
function when(v: string) {
  const d = new Date(v);
  if (!v || Number.isNaN(d.getTime())) return '';
  const h = d.getHours() % 12 || 12;
  return `${mdy(v)} ${h}:${pad(d.getMinutes())} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
}
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const stories = (n: number) => `${n} user ${n === 1 ? 'story' : 'stories'}`;
const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(1)}%` : '0%');
const TECHNICAL = /expect\(|locator|getBy|page\.|apiRequestContext|Error:|ENOENT|timeout(Error)? |\d+ms exceeded|strict mode|https?:\/\//i;
const firstLine = (s: unknown) => String(s ?? '').split('\n').map((l) => l.trim()).find(Boolean)?.replace(/^(Error|Blocked):\s*/i, '') ?? '';
const verdict = (s: string) => (s === 'Skipped' ? 'Blocked' : s);
/** A story title as a report row: "[IR-003] Standard Reporting Generation" -> "Standard Reporting Generation", without "Epic/Feature:". */
const ticketTitle = (t: unknown) => String(t ?? '').replace(/^\s*\[[^\]]*\]\s*/, '').replace(/^\s*(epic|feature)(\s*\/\s*(epic|feature))?\s*:\s*/i, '').trim();

// ---- facts from the dashboard ----

export interface ReportInput {
  groupIds?: number[]; name?: string;
  reportDate?: string; // YYYY-MM-DD; the date the report is filed under (default: today, cannot be in the future)
  info?: { projectName?: string; testLead?: string; phase?: string; status?: string; plannedStart?: string; plannedEnd?: string; actualStart?: string; actualEnd?: string };
  summary?: string;
  bottlenecks?: { bottleneck?: string; impact?: string; recommendation?: string }[];
  /** A Jira sprint ("Sprint 4"): the Defect Summary lists every Bug ticket of that sprint (open or closed, linked to a
   *  case or not; cancelled ones left out), as in the Defect Tracker export. */
  sprintBugs?: string;
}

interface Defect { caseId: string; defectId: string; description: string; reportedAt: string; status: string; assignee: string; resolvedAt: string; open: boolean; filed: boolean }

// Jira answers are kept for a few minutes: the dialog asks for the plan and then the export, with the same tickets.
const jiraCache = new Map<string, { at: number; issue: JiraIssue | null }>();
async function jiraIssues(keys: string[]) {
  const out = new Map<string, JiraIssue>();
  const todo = keys.filter((k) => { const c = jiraCache.get(k); if (c && Date.now() - c.at < 5 * 60_000) { if (c.issue) out.set(k, c.issue); return false; } return true; });
  const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 8000));
  await Promise.race([timeout, Promise.allSettled(todo.map(async (k) => {
    try { const i = await getIssue(k); jiraCache.set(k, { at: Date.now(), issue: i }); out.set(k, i); }
    catch { jiraCache.set(k, { at: Date.now(), issue: null }); } // not set up, no access or gone: the history's own status is used
  }))]);
  return out;
}

/** The current report's period: from the last locked report (or the start) to now. */
function currentPeriod(requested?: string, groupIds: number[] = []) {
  const prev = lastReport(groupIds);
  const now = new Date();
  const today = dayOf(now);
  const reportDate = isDay(requested) && requested <= today ? requested : today;
  return { prev, from: prev?.snap.periodTo ?? '', to: now.toISOString(), reportDate };
}

/** The Test Execution Summary row of each case: its Jira ticket (story title) instead of its module. The case's own story
 *  is the first ticket of its Requirement IDs; later ones are cross-references (UAT feedback "PROJ-26, PROJ-221/AC1" ->
 *  Customer Orders), else its module. rowOrder: row name -> Jira key number, rows without a ticket last. The Test
 *  Case export uses the same rows. */
export function ticketRows(cases: Row[]) {
  const refsOf = new Map(cases.map((c) => [c.id, rawCodesOf(c.requirement_ids).map((r) => aliasOf(r) ?? r.toUpperCase())]));
  const titles = new Map((db.prepare('SELECT code, title FROM story_titles').all() as Row[]).map((r) => [r.code as string, ticketTitle(r.title)]));
  const rowOf = new Map<string, string>();
  const rowOrder = new Map<string, number>();
  for (const c of cases) {
    const best = (refsOf.get(c.id) ?? []).find((r) => titles.get(r)) ?? '';
    const row = best ? titles.get(best)! : String(c.module || 'Other');
    rowOf.set(c.id, row);
    rowOrder.set(row, Math.min(rowOrder.get(row) ?? 1e9, /^[A-Z][A-Z0-9]*-\d+$/.test(best) ? Number(best.split('-')[1]) : 1e9));
  }
  return { rowOf, rowOrder };
}

/** A locked report shown / downloaded by ticket: its saved case statuses regrouped into ticket rows. The stored snapshot is
 *  not changed and the counts stay as they were locked; reports without saved cases (imported) keep their own rows. */
function byTicket(s: Snapshot): Snapshot {
  if (!s.cases.length) return s;
  const refs = new Map((db.prepare('SELECT id, requirement_ids FROM test_cases').all() as Row[]).map((r) => [r.id as string, r.requirement_ids]));
  const { rowOf, rowOrder } = ticketRows(s.cases.map((c) => ({ id: c.id, module: c.module, requirement_ids: refs.get(c.id) })));
  const modules = new Map<string, Counts>();
  for (const c of s.cases) {
    const row = rowOf.get(c.id) || c.module;
    const k = modules.get(row) ?? (Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Counts);
    k[c.bucket]++;
    modules.set(row, k);
  }
  const sum = (b: Bucket) => [...modules.values()].reduce((n, k) => n + k[b], 0);
  if (BUCKETS.some((b) => sum(b) !== s.total[b])) return s; // saved cases do not add up to the locked totals: keep it as locked
  return {
    ...s,
    cases: s.cases.map((c) => ({ ...c, module: rowOf.get(c.id) || c.module })),
    modules: [...modules].sort(([a], [b]) => (rowOrder.get(a) ?? 1e9) - (rowOrder.get(b) ?? 1e9)).map(([module, counts]) => ({ module, counts })),
  };
}

async function facts(body: ReportInput) {
  const groups = groupsForExport((body.groupIds ?? []).filter((n) => Number.isInteger(n) && n > 0));
  const { prev, from, to, reportDate } = currentPeriod(body.reportDate, groups.map((g) => g.id));
  const byCase = groupIdsByCase();
  const ids = groups.map((g) => g.id);
  const cases = latestCases().filter((c) => !ids.length || (byCase.get(c.id) ?? []).some((g) => ids.includes(g)));
  const inScope = new Set(cases.map((c) => c.id));
  const { rowOf, rowOrder } = ticketRows(cases);
  for (const c of cases) c.module = rowOf.get(c.id);
  const locked = new Set((db.prepare('SELECT test_case_id FROM locked_cases').all() as Row[]).map((r) => r.test_case_id as string));

  const issues = (db.prepare(`SELECT * FROM case_issues ORDER BY first_seen_at, id`).all() as Row[]).filter((i) => inScope.has(i.test_case_id));
  const jiraKeys = new Map((db.prepare('SELECT test_case_id, issue_key FROM bug_jira').all() as Row[]).map((r) => [r.test_case_id as string, String(r.issue_key)]));
  const bugIssues = issues.filter((i) => i.kind === 'Bug' && i.status !== 'Reclassified');
  const jira = await jiraIssues([...new Set([...jiraKeys].filter(([id]) => inScope.has(id)).map(([, k]) => k))]);
  const caseById = new Map(cases.map((c) => [c.id, c]));

  // Current status of each case, in the template's buckets. A failed case whose Jira ticket is done waits for a retest.
  // Sprint carry-over: a case that is also in an earlier sprint (a group with a lower id, not part of this report) and has not
  // been executed since it was added to this sprint (the newest selected group) is counted by how it ended before:
  // Failed -> Retest; Blocked / Not Started -> Deferred. Once executed in this sprint it shows its real result.
  const sprint = groups.length ? groups.reduce((a, b) => (b.id > a.id ? b : a)) : null;
  const memberships = new Map<string, { group_id: number; added_at: string }[]>();
  for (const m of db.prepare('SELECT group_id, test_case_id, added_at FROM case_group_members').all() as Row[]) {
    memberships.set(m.test_case_id, [...(memberships.get(m.test_case_id) ?? []), { group_id: m.group_id, added_at: String(m.added_at) }]);
  }
  const enteredAt = new Map<string, string>(); // carried-over case -> when it was added to this sprint
  if (sprint) {
    for (const c of cases) {
      const ms = memberships.get(c.id) ?? [];
      const mine = ms.find((m) => m.group_id === sprint.id);
      if (mine && ms.some((m) => m.group_id < sprint.id && !ids.includes(m.group_id))) enteredAt.set(c.id, mine.added_at);
    }
  }
  // Every execution with its effective result, oldest first: the automated runs (the tester's correction wins on the run it
  // applies to) and the results set by hand on cases that were never run (kept under run 0, dated when they were set).
  const executions = (db.prepare(`
    SELECT r.test_case_id id, CASE WHEN o.run_id = r.run_id THEN o.status ELSE r.status END AS status, u.started_at
    FROM results r JOIN runs u ON u.id = r.run_id LEFT JOIN status_override o ON o.test_case_id = r.test_case_id
    WHERE u.track = 'sit' AND (CASE WHEN o.run_id = r.run_id THEN o.status ELSE r.status END) IN ('Passed','Failed','Blocked','Skipped')
    UNION ALL
    SELECT o.test_case_id id, o.status, o.updated_at started_at FROM status_override o
    WHERE o.run_id = 0 AND o.status IN ('Passed','Failed','Blocked') AND ${LATEST_RUN('o.test_case_id')} IS NULL
    ORDER BY started_at`).all() as Row[]).filter((r) => inScope.has(r.id));
  const history = new Map<string, { status: string; at: string }[]>();
  for (const r of executions) history.set(r.id, [...(history.get(r.id) ?? []), { status: verdict(r.status), at: String(r.started_at) }]);
  // A result the tester set by hand counts as executed when it was set (a carried-over case retested by hand in this sprint).
  const setAt = new Map((db.prepare(`SELECT test_case_id, updated_at FROM status_override o
    WHERE o.status IN ('Passed','Failed','Blocked') AND o.run_id = COALESCE(${LATEST_RUN('o.test_case_id')}, 0)`).all() as Row[])
    .map((r) => [r.test_case_id as string, String(r.updated_at)]));
  const bucketOf = (c: Row): Bucket => {
    const s = verdict(c.status);
    if (s === 'Queued' || s === 'Running') return 'inProgress';
    const entered = enteredAt.get(c.id);
    if (entered) {
      const h = history.get(c.id) ?? [];
      if (!h.some((x) => x.at >= entered) && !((setAt.get(c.id) ?? '') >= entered)) { // nothing executed in this sprint yet
        const last = h[h.length - 1]?.status;
        return last === 'Failed' ? 'retest' : last === 'Blocked' || locked.has(c.id) ? 'deferred' : 'notStarted';
      }
    }
    if (s === 'Failed') return jira.get(jiraKeys.get(c.id) ?? '')?.statusCategory === 'done' ? 'retest' : 'failed';
    if (s === 'Passed') return 'passed';
    if (s === 'Blocked') return 'blocked';
    return locked.has(c.id) ? 'deferred' : 'notStarted'; // locked = deliberately left out of the runs
  };
  let modules = new Map<string, { counts: Counts; ids: Record<Bucket, string[]> }>();
  const empty = () => Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Counts;
  const total = empty();
  const bucketIds = Object.fromEntries(BUCKETS.map((b) => [b, [] as string[]])) as Record<Bucket, string[]>;
  const snapCases: SnapCase[] = [];
  for (const c of cases) {
    const m = String(c.module || 'Other');
    const entry = modules.get(m) ?? { counts: empty(), ids: Object.fromEntries(BUCKETS.map((b) => [b, [] as string[]])) as Record<Bucket, string[]> };
    const b = bucketOf(c);
    entry.counts[b]++; entry.ids[b].push(c.id); total[b]++; bucketIds[b].push(c.id);
    modules.set(m, entry);
    snapCases.push({ id: c.id, name: String(c.name ?? ''), module: m, bucket: b, ...(enteredAt.has(c.id) ? { carriedOver: true } : {}) });
  }
  modules = new Map([...modules].sort(([a], [b]) => (rowOrder.get(a) ?? 1e9) - (rowOrder.get(b) ?? 1e9)));

  // What was executed in the period (the last result of each case), and the first / last execution overall.
  const inPeriod = new Map<string, Row>();
  for (const r of executions) if (r.started_at >= from && r.started_at < to) inPeriod.set(r.id, r);
  const firstRun = executions[0]?.started_at ?? '';
  const lastRun = executions[executions.length - 1]?.started_at ?? '';

  // Work in the period that is not an execution: test cases written / changed, user stories added / changed.
  const caseEvents = (db.prepare(`SELECT test_case_id id, type FROM case_events WHERE type IN ('created','edited') AND at >= ? AND at < ?`).all(from, to) as Row[])
    .filter((e) => inScope.has(e.id));
  const created = [...new Set(caseEvents.filter((e) => e.type === 'created').map((e) => e.id as string))];
  const edited = [...new Set(caseEvents.filter((e) => e.type === 'edited' && !created.includes(e.id)).map((e) => e.id as string))];
  const storiesNew = (db.prepare('SELECT code FROM user_stories WHERE created_at >= ? AND created_at < ?').all(from, to) as Row[]).map((r) => r.code as string);
  const storiesChanged = [...new Set((db.prepare('SELECT code FROM user_story_changes WHERE at >= ? AND at < ?').all(from, to) as Row[]).map((r) => r.code as string))].filter((c) => !storiesNew.includes(c));
  const activity = { created, edited, storiesNew, storiesChanged };

  const reporter = exportSettings().executedBy || 'QA';
  // Only the bugs linked to a Jira ticket, one row per ticket (several cases can share one). The ticket is the defect:
  // its key, summary, status and assignee; the bug history gives the dates (and the status when Jira cannot be reached).
  const byKey = new Map<string, { caseIds: string[]; issues: Row[]; linkedAt: string }>();
  for (const l of db.prepare('SELECT test_case_id, issue_key, linked_at FROM bug_jira ORDER BY linked_at').all() as Row[]) {
    if (!inScope.has(l.test_case_id)) continue;
    const its = bugIssues.filter((i) => i.test_case_id === l.test_case_id);
    if (!its.length && issues.some((i) => i.test_case_id === l.test_case_id && i.kind === 'Bug')) continue; // reclassified "not a bug"
    const key = String(l.issue_key);
    const e = byKey.get(key) ?? { caseIds: [], issues: [], linkedAt: String(l.linked_at) };
    e.caseIds.push(l.test_case_id); e.issues.push(...its);
    byKey.set(key, e);
  }
  const defects: Defect[] = [...byKey.entries()].map(([key, e]) => {
    const ticket = jira.get(key);
    const historyOpen = !e.issues.length || e.issues.some((i) => i.status === 'Open');
    const open = ticket ? ticket.statusCategory !== 'done' : historyOpen;
    const names = e.caseIds.map((id) => caseById.get(id)?.name).filter(Boolean);
    const line = firstLine(e.issues[e.issues.length - 1]?.summary);
    const fallback = `${names[0] ?? ''}${line && !TECHNICAL.test(line) ? ` - ${line}` : ''}`; // a raw automation error says nothing to the readers
    const resolved = e.issues.map((i) => i.resolved_at).filter(Boolean).sort().pop() ?? '';
    return {
      caseId: e.caseIds[0], defectId: key,
      description: clip(`${idRanges(e.caseIds)}: ${ticket?.summary || fallback}`, 220),
      reportedAt: e.issues.map((i) => i.filed_at ?? i.first_seen_at).filter(Boolean).sort()[0] ?? e.linkedAt,
      status: ticket?.status || (open ? 'Open' : 'Resolved'),
      assignee: ticket?.assignee ?? '',
      resolvedAt: open ? '' : resolved,
      open, filed: true,
    };
  }).sort((a, b) => Number(b.open) - Number(a.open)); // open first, each part in the order they were linked

  // The Defect Summary rows against the previous report: open ones always, closed ones only in the period they closed in.
  const before = new Map((prev?.snap.allDefects ?? []).map((d) => [d.defectId, d]));
  const shownDefects: SnapDefect[] = defects.flatMap((d) => {
    const o = before.get(d.defectId);
    if (!d.open && prev && o && !o.open) return []; // closed in an earlier period
    const change: SnapDefect['change'] = !prev ? '' : !o ? 'New' : o.open && !d.open ? 'Closed' : o.status !== d.status ? 'Changed' : '';
    const { caseId: _c, filed: _f, ...rest } = d;
    return [{ ...rest, change, ...(o && o.status !== d.status ? { was: o.status } : {}) }];
  });

  // Open blockers, grouped by their reason.
  const blockerReason = new Map(issues.filter((i) => i.kind === 'Blocked' && i.status === 'Open').map((i) => [i.test_case_id as string, firstLine(i.summary)]));
  const blockers = new Map<string, Row[]>();
  for (const c of cases.filter((x) => bucketOf(x) === 'blocked')) {
    const reason = blockerReason.get(c.id) || firstLine(c.note) || 'No reason recorded';
    blockers.set(reason, [...(blockers.get(reason) ?? []), c]);
  }

  const changes = prev ? diffCases(prev.snap.cases, snapCases) : [];
  return {
    groups, reportDate, from, to, prev, cases, snapCases, modules, total, bucketIds, inPeriod, firstRun, lastRun,
    defects, shownDefects, blockers, reporter, activity, changes, sprint, carried: snapCases.filter((c) => c.carriedOver),
  };
}
type Facts = Awaited<ReturnType<typeof facts>>;

// ---- drafts for the dialog ----

function suggestedStatus(f: Facts, plannedEnd?: string) {
  const all = f.cases.length, done = executedOf(f.total);
  if (!done && !f.total.blocked) return { status: 'Not Started', why: 'no test case has been executed yet' };
  if (f.total.passed === all) return { status: 'Completed', why: 'every test case passed' };
  if (isDay(plannedEnd) && plannedEnd < dayOf(new Date())) return { status: 'Delayed', why: `the planned end date (${mdy(plannedEnd)}) has passed` };
  const open = f.total.failed + f.total.blocked + f.total.retest;
  return { status: 'At Risk', why: open ? `${plural(open, 'test case')} failed, blocked or waiting for a retest` : `${plural(all - done, 'test case')} not executed yet` };
}

const periodText = (f: Facts) => (f.prev ? `since the last report (${when(f.from)})` : 'since the start of testing');

/** "- Fixed (...): TC-101, TC-104" lines, one per kind of change. */
function changeLines(changes: Change[]) {
  const by = new Map<string, Change[]>();
  for (const c of changes) by.set(c.kind, [...(by.get(c.kind) ?? []), c]);
  return [...by.entries()].map(([k, cs]) => `- ${CHANGE_LABEL[k as Change['kind']]}: ${cs.length > 6 ? idRanges(cs.map((c) => c.id)) : cs.map((c) => `${c.id}${c.from && c.to ? ` (${BUCKET_LABEL[c.from]} → ${BUCKET_LABEL[c.to]})` : ''}`).join(', ')}.`);
}

function summaryDraft(f: Facts) {
  const lines = ['Detailed Summary of what was tested today:'];
  const t = [...f.inPeriod.values()];
  const by = (s: string) => t.filter((r) => verdict(r.status) === s).length;
  if (t.length) {
    const mods = new Map<string, Row[]>();
    for (const r of t) { const m = String(f.cases.find((c) => c.id === r.id)?.module || 'Other'); mods.set(m, [...(mods.get(m) ?? []), r]); }
    lines.push(`- ${plural(t.length, 'test case')} executed ${periodText(f)} across ${plural(mods.size, 'ticket')}: ${by('Passed')} passed, ${by('Failed')} failed, ${by('Blocked')} blocked.`);
    for (const [m, rs] of mods) {
      const n = (s: string) => rs.filter((r) => verdict(r.status) === s).length;
      lines.push(`  - ${m}: ${rs.length} executed (${[['passed', n('Passed')], ['failed', n('Failed')], ['blocked', n('Blocked')]].filter((x) => x[1]).map((x) => `${x[1]} ${x[0]}`).join(', ')})`);
    }
  } else {
    lines.push(`- No test execution ${periodText(f)}.${f.lastRun ? ` Last execution: ${mdy(f.lastRun)}.` : ''}`);
  }
  const a = f.activity;
  const work = [
    a.created.length && `${plural(a.created.length, 'test case')} written (${idRanges(a.created)})`,
    a.edited.length && `${plural(a.edited.length, 'test case')} updated`,
    a.storiesNew.length && `${stories(a.storiesNew.length)} added (${a.storiesNew.join(', ')})`,
    a.storiesChanged.length && `${stories(a.storiesChanged.length)} updated (${a.storiesChanged.join(', ')})`,
  ].filter(Boolean);
  if (work.length) lines.push(`- Test preparation: ${work.join('; ')}.`);
  const all = f.cases.length, ex = executedOf(f.total);
  lines.push(`- Overall: ${ex} of ${plural(all, 'test case')} executed (${pct(ex, all)}), pass rate ${pct(f.total.passed, ex)}; ${plural(f.total.failed + f.total.retest, 'failed case')}, ${plural(f.total.blocked, 'blocked case')}.`);

  if (f.carried.length) {
    const n = (b: Bucket) => f.carried.filter((c) => c.bucket === b).length;
    lines.push(`- Carried over from earlier sprints: ${plural(f.carried.length, 'test case')} (${n('retest')} to retest, ${n('deferred')} deferred, ${n('notStarted')} not started, ${f.carried.length - n('retest') - n('deferred') - n('notStarted')} already executed in ${f.sprint?.name}).`);
  }

  if (f.prev) {
    lines.push('', `Changes since the last report (${mdy(f.prev.snap.reportDate)}):`);
    lines.push(...(f.changes.length ? changeLines(f.changes) : ['- No test case status changed.']));
  }

  const openBugs = f.defects.filter((d) => d.open);
  lines.push('', 'Next Steps:');
  const next: string[] = [];
  if (f.bucketIds.retest.length) next.push(`Retest the cases whose fixes are done: ${idRanges(f.bucketIds.retest)}.`);
  if (f.bucketIds.failed.length) next.push(`Follow up the fixes of ${plural(f.bucketIds.failed.length, 'failed case')} and retest once delivered: ${idRanges(f.bucketIds.failed)}.`);
  if (openBugs.length) next.push(`Follow up the ${plural(openBugs.length, 'open Jira defect')} with the development team: ${openBugs.map((d) => d.defectId).join(', ')}.`);
  if (f.bucketIds.blocked.length) next.push(`Remove the blockers of ${plural(f.bucketIds.blocked.length, 'blocked case')} (see Bottlenecks) and execute them.`);
  if (f.bucketIds.notStarted.length) next.push(`Execute the ${plural(f.bucketIds.notStarted.length, 'remaining test case')}: ${idRanges(f.bucketIds.notStarted)}.`);
  if (!next.length) next.push('All test cases passed: prepare the test completion sign-off.');
  lines.push(...next.map((n) => `- ${n}`));
  return lines.join('\n');
}

// The kind of blocker, by the words of its reason, and what to do about it. The first match wins.
const BLOCKER_KINDS: [string, RegExp, string][] = [
  ['missing', /no .*(action|option|button|screen|field)|there is no|not (implemented|available|supported)|does not (exist|have)|has no|read-only|missing|out of scope/i,
    'Confirm with the BA / development team whether this is in scope for the release; build it, or update / defer the test cases accordingly.'],
  ['access', /account|user|role|permission|access|login|sign.?in|pingone|credential|session|403/i,
    'Provide the needed test accounts / access in the test environment (or a safe way to create them), then execute the blocked cases.'],
  ['data', /data|record|seed|transaction|customer|order/i,
    'Prepare the required test data in the environment (with the team that owns it), then execute the blocked cases.'],
  ['environment', /timeout|slow|environment|down|unavailable|deploy|server|network/i,
    'Stabilise the test environment with the development / DevOps team and agree on a stable test window, then re-run.'],
];
/** The reason up to its first ";" / ":" / sentence end ("Settings > Order numbering is read-only (...)"); a short
 *  lead-in like "MDM-003/AC4:" is skipped. */
function gist(reason: string) {
  const parts = reason.split(/;\s|:\s|\.\s/).map((p) => p.replace(/\.$/, '').trim()).filter(Boolean);
  return parts.find((p) => p.length >= 20) ?? parts[0] ?? reason.trim();
}
// Judged on the gist first: the rest of a reason often names side effects ("Admin gets HTTP 403 ...") that are not the cause.
const blockerKind = (reason: string) => BLOCKER_KINDS.find(([, re]) => re.test(gist(reason))) ?? BLOCKER_KINDS.find(([, re]) => re.test(reason))
  ?? ['other', /./, 'Agree on an owner and a target date to remove the blocker, then execute the blocked cases.'];

function bottleneckDrafts(f: Facts) {
  // Blocked cases of one module with the same kind of blocker make one row; their reasons are listed once each.
  const groups = new Map<string, { module: string; kind: (typeof BLOCKER_KINDS)[number]; reasons: string[]; cases: Row[] }>();
  for (const [reason, cs] of f.blockers) {
    for (const c of cs) {
      const kind = blockerKind(reason), module = String(c.module || 'Other');
      const g = groups.get(`${module}|${kind[0]}`) ?? { module, kind, reasons: [], cases: [] };
      if (!g.reasons.includes(gist(reason))) g.reasons.push(gist(reason));
      g.cases.push(c);
      groups.set(`${module}|${kind[0]}`, g);
    }
  }
  const rows = [...groups.values()].sort((a, b) => b.cases.length - a.cases.length).map((g) => ({
    bottleneck: clip(g.reasons.join('; '), 400) + (g.reasons.join('; ').length > 400 ? '…' : ''),
    impact: `${plural(g.cases.length, 'test case')} blocked in ${g.module}: ${idRanges(g.cases.map((c) => c.id))}.`,
    recommendation: g.kind[2],
  }));
  for (const [m, e] of f.modules) {
    const ids = [...e.ids.failed, ...e.ids.retest];
    if (!ids.length) continue;
    const high = f.cases.filter((c) => ids.includes(c.id) && /high|critical/i.test(String(c.priority ?? ''))).map((c) => c.id);
    rows.push({
      bottleneck: `${plural(ids.length, 'failed test case')} in ${m}`,
      impact: `${idRanges(ids)} cannot be signed off; ${m} is not ready for release until they are fixed and retested.`,
      recommendation: `Prioritise the fixes${high.length ? ` (High priority first: ${idRanges(high)})` : ''} with the development team and schedule a retest when they are deployed.`,
    });
  }
  return rows;
}

const SYSTEM = () => `You write the narrative parts of a daily Test Report for ${project.appLabel()}, for project stakeholders.
Each report covers the period since the previous report; the earlier reports are kept in the history, so write about THIS period only and do not repeat their history.
You get the facts as JSON: the counts per module, what was executed in the period, the case status changes since the previous report, test preparation work, open defects, blocked cases with their reasons and the previous report's bottlenecks.
- "summary": plain text, the Executive Summary. Start with the line "Detailed Summary of what was tested today:", then 2-6 "- " bullets (what was executed in the period by module, results, test preparation work if any, one line of overall progress and rates). If there is a previous report, then an empty line, "Changes since the last report (<its date>):" and "- " bullets of the status changes (regressions first; "- No test case status changed." if none). Then an empty line, "Next Steps:" and 2-6 "- " bullets. Use only the facts given; cite case IDs as ranges like "TC-101 to TC-105".
- "bottlenecks": 1-5 rows of what slows or stops testing NOW (group related blockers / defects). Keep a previous bottleneck that still applies (same wording, updated impact), drop the ones that are solved. "bottleneck": what it is; "impact": which cases / modules it affects and why it matters; "recommendation": a concrete action with who should act.
Business tone, short sentences, no markdown other than the "- " bullets.
You cannot use tools and must not ask questions. Reply with ONE JSON object and nothing else:
{"summary":"...","bottlenecks":[{"bottleneck":"...","impact":"...","recommendation":"..."}]}`;

function promptText(f: Facts) {
  const k = f.total, all = f.cases.length;
  return 'Facts for the report:\n' + JSON.stringify({
    reportDate: mdy(f.reportDate), period: f.prev ? `${when(f.from)} to ${when(f.to)}` : `start of testing to ${when(f.to)}`,
    previousReport: f.prev ? mdy(f.prev.snap.reportDate) : null,
    scope: f.groups.length ? joinNames(f.groups.map((g) => g.name)) : 'all test cases',
    totals: { testCases: all, executed: executedOf(k), ...k, executionRate: pct(executedOf(k), all), passRate: pct(k.passed, executedOf(k)) },
    modules: [...f.modules.entries()].map(([module, e]) => ({ module, ...e.counts })),
    executedInPeriod: [...f.inPeriod.values()].map((r) => ({ id: r.id, module: f.cases.find((c) => c.id === r.id)?.module, result: verdict(r.status) })),
    statusChangesSincePreviousReport: f.changes.map((c) => ({ id: c.id, module: c.module, kind: CHANGE_LABEL[c.kind], from: c.from && BUCKET_LABEL[c.from], to: c.to && BUCKET_LABEL[c.to] })),
    testPreparation: { testCasesWritten: idRanges(f.activity.created), testCasesUpdated: f.activity.edited.length, userStoriesAdded: f.activity.storiesNew, userStoriesUpdated: f.activity.storiesChanged },
    lastExecution: mdy(f.lastRun),
    openDefects: f.defects.filter((d) => d.open).map((d) => ({ id: d.defectId, description: d.description, status: d.status })),
    defectsClosedInPeriod: f.shownDefects.filter((d) => d.change === 'Closed').map((d) => d.defectId),
    waitingForRetest: f.bucketIds.retest, notStarted: idRanges(f.bucketIds.notStarted),
    blocked: [...f.blockers.entries()].map(([reason, cs]) => ({ reason, cases: cs.map((c) => `${c.id} (${c.module})`) })),
    previousBottlenecks: f.prev?.snap.bottlenecks ?? [],
  }, null, 1);
}

/** What the dialog shows: the counts, the defaults it can change and the drafts it can edit. */
export async function reportPlan(body: ReportInput) {
  const tpl = template();
  const f = await facts(body);
  const s = suggestedStatus(f, body.info?.plannedEnd);
  const locked = reportOn(f.reportDate);
  return {
    template: { name: tpl.name, uploadedAt: tpl.uploadedAt },
    reportDate: f.reportDate, period: { from: f.from, to: f.to },
    previous: f.prev ? { id: f.prev.id, reportDate: f.prev.snap.reportDate, lockedAt: f.prev.snap.periodTo, bottlenecks: f.prev.snap.bottlenecks } : null,
    lockedToday: locked ? { id: locked.id, lockedAt: locked.snap.periodTo } : null,
    cases: f.cases.length, executed: executedOf(f.total), totals: f.total,
    sprint: f.sprint?.name ?? '', carriedOver: f.carried.length,
    modules: [...f.modules.entries()].map(([module, e]) => ({ module, executed: executedOf(e.counts), ...e.counts })),
    defects: { total: f.defects.length, open: f.defects.filter((d) => d.open).length, shown: f.shownDefects.length, closedInPeriod: f.shownDefects.filter((d) => d.change === 'Closed').length },
    executedInPeriod: f.inPeriod.size, changes: f.changes, activity: f.activity,
    statuses: STATUSES, suggestedStatus: s.status, statusWhy: s.why,
    actualStart: f.firstRun ? dayOf(new Date(f.firstRun)) : '', lastExecution: f.lastRun ? dayOf(new Date(f.lastRun)) : '',
    testLead: exportSettings().executedBy,
    summary: summaryDraft(f), bottlenecks: bottleneckDrafts(f),
    prompt: { system: SYSTEM(), text: promptText(f) },
  };
}

// ---- snapshot (what a sheet is made of) ----

const cleanBottlenecks = (given: ReportInput['bottlenecks']) => (Array.isArray(given) ? given : [])
  .map((b) => ({ bottleneck: clip(b?.bottleneck, 1000), impact: clip(b?.impact, 1000), recommendation: clip(b?.recommendation, 1000) }))
  .filter((b) => b.bottleneck || b.impact || b.recommendation);

function snapshotOf(f: Facts, body: ReportInput): Snapshot {
  const info = body.info ?? {};
  const status = STATUSES.includes(String(info.status)) ? String(info.status) : suggestedStatus(f, info.plannedEnd).status;
  return {
    reportDate: f.reportDate, periodFrom: f.from, periodTo: f.to,
    scope: { groupIds: f.groups.map((g) => g.id), names: f.groups.map((g) => g.name) },
    previous: f.prev ? { id: f.prev.id, reportDate: f.prev.snap.reportDate } : null,
    cases: f.snapCases,
    modules: [...f.modules.entries()].map(([module, e]) => ({ module, counts: e.counts })), total: f.total,
    executedInPeriod: [...f.inPeriod.values()].map((r) => ({ id: r.id as string, status: verdict(r.status) })),
    firstRun: f.firstRun, lastRun: f.lastRun, reporter: f.reporter,
    defects: f.shownDefects,
    allDefects: f.defects.map((d) => ({ defectId: d.defectId, status: d.status, open: d.open })),
    defectTotals: { total: f.defects.length, open: f.defects.filter((d) => d.open).length },
    info: {
      projectName: info.projectName || project.projectName(), testLead: info.testLead || f.reporter, phase: info.phase ?? '', status,
      plannedStart: isDay(info.plannedStart) ? info.plannedStart : '', plannedEnd: isDay(info.plannedEnd) ? info.plannedEnd : '',
      actualStart: isDay(info.actualStart) ? info.actualStart : f.firstRun, actualEnd: isDay(info.actualEnd) ? info.actualEnd : status === 'Completed' ? f.lastRun : '',
    },
    summary: String(body.summary ?? '').trim() || summaryDraft(f),
    bottlenecks: Array.isArray(body.bottlenecks) ? cleanBottlenecks(body.bottlenecks) : bottleneckDrafts(f),
    name: String(body.name ?? ''),
  };
}

// ---- workbook ----

function template() {
  const t = newestKnowledgeXlsx(TEMPLATE_NAME);
  if (!t) throw new ReportError('No test report template found. Upload the Test Report Template (.xlsx) in Melon Chat → Project knowledge.', 404);
  if (t.missing) throw new ReportError(`The test report template "${t.name}" is listed in Project knowledge but its file is missing. Upload it again.`, 404);
  return t;
}

type Value = string | number | { f: string; v: string | number } | undefined;
interface TplRow { attrs: string; styles: Map<string, string> }

function cellXml(col: string, n: number, s: string | undefined, v: Value) {
  const sa = s ? ` s="${s}"` : '';
  if (v === undefined || v === '') return `<c r="${col}${n}"${sa}/>`;
  if (typeof v === 'number') return `<c r="${col}${n}"${sa}><v>${v}</v></c>`;
  if (typeof v === 'object') {
    const str = typeof v.v === 'string';
    return `<c r="${col}${n}"${sa}${str ? ' t="str"' : ''}><f>${esc(v.f)}</f><v>${str ? esc(String(v.v)) : v.v}</v></c>`;
  }
  return `<c r="${col}${n}"${sa} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
}

/** Wrapped text height: lines of `chars` characters at 16pt each (merged cells do not grow by themselves in Excel). */
function heightFor(texts: [string, number][], min = 15.75) {
  const lines = Math.max(1, ...texts.map(([t, chars]) => String(t ?? '').split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / chars)), 0)));
  return Math.max(min, lines * 16 + 4);
}

const sheetNameOf = (s: Snapshot) => `Test Summary Report ${mdy(s.reportDate).replace(/\//g, '-')}`;
const defectStatus = (d: SnapDefect) => d.change === 'New' ? `${d.status} (new)` : d.was ? `${d.status} (was ${d.was})` : d.status;

/** The template's sheet filled with one snapshot. TEXT / SUMMARY = the two wrapped-text styles added to styles.xml. */
function fillSheet(tplXml: string, s: Snapshot, TEXT: string, SUMMARY: string) {
  let xml = tplXml;
  // Template rows, by number: their attributes and the style of each column.
  const tplRows = new Map<number, TplRow>();
  const rowXmls = new Map<number, string>();
  for (const m of xml.matchAll(/<row r="(\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const n = Number(m[1]);
    rowXmls.set(n, m[0]);
    tplRows.set(n, { attrs: m[2].replace(/\s*ht="[^"]*"|\s*customHeight="[^"]*"/g, ''), styles: new Map([...(m[3] ?? '').matchAll(/<c r="([A-Z]+)\d+"[^>]*?\ss="(\d+)"/g)].map((c) => [c[1], c[2]])) });
  }
  const tplRow = (n: number) => tplRows.get(n) ?? { attrs: '', styles: new Map<string, string>() };

  /** One row in the look of template row `like`, numbered n. */
  const row = (like: number, n: number, values: Record<string, Value> = {}, opts: { styles?: Record<string, string>; ht?: number } = {}) => {
    const t = tplRow(like);
    const ht = opts.ht ? ` ht="${opts.ht}" customHeight="1"` : '';
    return `<row r="${n}"${t.attrs}${ht}>${COLS.map((c) => cellXml(c, n, opts.styles?.[c] ?? t.styles.get(tplCol(c)), values[c])).join('')}</row>`;
  };

  // ---- rows 1-13: as-of date, project information, Executive Summary ----
  const info = s.info;
  const fixed: Record<number, Record<string, Value>> = {
    3: { A: `As of ${mdy(s.reportDate)}` },
    5: { A: 'Project Name:', B: info.projectName, F: 'Testing Status', G: info.status },
    6: { A: 'Test Lead:', B: info.testLead, F: 'Testing Phase', G: info.phase },
    7: { A: 'Planned Start Date', B: mdy(info.plannedStart), F: 'Actual Start Date', G: mdy(info.actualStart) },
    8: { A: 'Planned End Date', B: mdy(info.plannedEnd), F: 'Actual End Date', G: mdy(info.actualEnd) },
    11: { A: s.summary },
  };
  const top: string[] = [];
  for (let n = 1; n <= 13; n++) {
    const values = fixed[n] ?? {};
    if (!rowXmls.has(n)) { top.push(row(n, n, values)); continue; }
    const keep: Record<string, string> = Object.fromEntries([...rowXmls.get(n)!.matchAll(/<c r="([A-Z]+)\d+"[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g)].map((c) => [c[1], c[0]]));
    const t = tplRow(n);
    // One column wider: the template's I (right edge) moves to J, the new I is an empty cell in the look of H.
    if (keep.I) keep.J = keep.I.replace(`r="I${n}"`, `r="J${n}"`);
    if (keep.H) keep.I = cellXml('I', n, t.styles.get('H'), undefined);
    const ht = n === 11 ? ` ht="${heightFor([[String(values.A), 160]], 118.5)}" customHeight="1"` : (rowXmls.get(n)?.match(/\sht="[^"]*" customHeight="1"/)?.[0] ?? '');
    const st = n === 11 ? { A: SUMMARY } as Record<string, string> : {};
    const cells = [...new Set([...Object.keys(keep), ...Object.keys(values)])]
      .sort((a, b) => a.length - b.length || a.localeCompare(b))
      .map((c) => (c in values ? cellXml(c, n, st[c] ?? t.styles.get(c), values[c]) : keep[c]));
    top.push(`<row r="${n}"${t.attrs}${ht}>${cells.join('')}</row>`);
  }

  // ---- rows 14+: rebuilt from the template's rows 14-29 ----
  const out: string[] = [];
  const merges: string[] = [];
  let n = 14;
  // A Module, B # of Test Cases (= all statuses), C Executed, D-J the statuses (BUCKETS order).
  out.push(row(14, n++, { A: 'Module', B: '# of Test Cases', C: 'Executed', D: 'Not Started', E: 'Passed', F: 'Failed', G: 'Blocked', H: 'In Progress', I: 'Retest', J: 'Deferred' }));
  const firstModule = n;
  const mods = s.modules.length ? s.modules : [{ module: '(no test cases)', counts: Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Counts }];
  const casesOf = (k: Counts) => BUCKETS.reduce((sum, b) => sum + k[b], 0);
  for (const { module, counts: k } of mods) {
    out.push(row(15, n, {
      A: module, B: { f: `SUM(D${n}:J${n})`, v: casesOf(k) }, C: { f: `E${n}+F${n}+I${n}`, v: executedOf(k) },
      ...Object.fromEntries(BUCKETS.map((b, i) => [COLS[i + 3], k[b]])),
    }, { styles: { A: tplRow(15).styles.get('A')!, ...Object.fromEntries(COLS.slice(1).map((c) => [c, tplRow(15).styles.get('B')!])) } }));
    n++;
  }
  const totalRow = n;
  const totalOf = (i: number) => i === 0 ? casesOf(s.total) : i === 1 ? executedOf(s.total) : s.total[BUCKETS[i - 2]];
  const sumOf = (c: string, i: number) => ({ f: `SUM(${c}${firstModule}:${c}${totalRow - 1})`, v: totalOf(i) });
  out.push(row(16, n++, { A: 'Total', ...Object.fromEntries(COLS.slice(1).map((c, i) => [c, sumOf(c, i)])) }));
  out.push(row(17, n++));
  const all = casesOf(s.total), ex = executedOf(s.total);
  const rates: [string, string, number][] = [
    ['Execution Rate vs. Tested', `IFERROR(C${totalRow}/B${totalRow},0)`, all ? ex / all : 0],
    ['Pass Rate vs Tested', `IFERROR(E${totalRow}/C${totalRow},0)`, ex ? s.total.passed / ex : 0],
    ['Failed Rate vs Tested', `IFERROR(F${totalRow}/C${totalRow},0)`, ex ? s.total.failed / ex : 0],
  ];
  rates.forEach(([label, formula, v], i) => {
    out.push(row(18 + i, n, { A: label, D: { f: formula, v: Number(v.toFixed(6)) } }));
    merges.push(`A${n}:C${n}`, `D${n}:J${n}`);
    n++;
  });
  out.push(row(21, n++));

  // Defect Summary: #, Defect ID, Description, Reported (by), Date Reported, Status, Assignee, Date Resolved (H:J).
  out.push(row(22, n, { A: 'Defect Summary' })); merges.push(`A${n}:J${n}`); n++;
  out.push(row(23, n, { A: '#', B: 'Defect ID', C: 'Defect Description', D: 'Reported', E: 'Date Reported', F: 'Status', G: 'Assignee', H: 'Date Resolved' })); merges.push(`H${n}:J${n}`); n++;
  const center = tplRow(24).styles.get('C') ?? '30';
  const defectStyles = { A: center, B: center, C: TEXT, D: center, E: center, F: center, G: center, H: center, I: center, J: center };
  const firstDefect = n;
  if (!s.defects.length) {
    out.push(row(24, n, { A: '', C: s.defectTotals.total ? 'No open defects; no defect closed in this period.' : 'No defects linked to Jira.' }, { styles: defectStyles }));
    merges.push(`H${n}:J${n}`); n++;
  }
  s.defects.forEach((d, i) => {
    out.push(row(24, n, {
      A: i + 1, B: d.defectId, C: d.description, D: s.reporter, E: mdy(d.reportedAt), F: defectStatus(d), G: d.assignee, H: mdy(d.resolvedAt),
    }, { styles: defectStyles, ht: heightFor([[d.description, 16], [defectStatus(d), 12]]) }));
    merges.push(`H${n}:J${n}`);
    n++;
  });
  const { total: dTotal, open } = s.defectTotals;
  const earlier = dTotal - s.defects.length;
  out.push(row(25, n++, {
    A: 'Total', B: s.defects.length ? { f: `COUNTA(B${firstDefect}:B${n - 2})`, v: s.defects.length } : 0,
    C: `${open} open, ${dTotal - open} resolved${earlier > 0 ? ` (${earlier} closed in earlier reports, not listed)` : ''}`,
  }));
  out.push(row(26, n++));

  // Bottlenecks & Strategic Recommendations: Bottleneck (A:B), Impact (C:E), Recommendation (F:J).
  out.push(row(27, n, { A: 'BOTTLENECKS & STRATEGIC RECOMMENDATIONS' })); merges.push(`A${n}:J${n}`); n++;
  out.push(row(28, n, { A: 'Identified Bottleneck', C: 'Impact', F: 'Strategic Recommendation' })); merges.push(`A${n}:B${n}`, `C${n}:E${n}`, `F${n}:J${n}`); n++;
  const bStyles = Object.fromEntries(COLS.map((c) => [c, TEXT]));
  const bn = s.bottlenecks.map((b) => ({ a: b.bottleneck, c: b.impact, f: b.recommendation }));
  for (const b of bn.length ? bn : [{ a: 'None identified.', c: '', f: '' }]) {
    out.push(row(29, n, { A: b.a, C: b.c, F: b.f }, { styles: bStyles, ht: heightFor([[b.a, 44], [b.c, 48], [b.f, 62]]) }));
    merges.push(`A${n}:B${n}`, `C${n}:E${n}`, `F${n}:J${n}`);
    n++;
  }
  const last = n - 1;

  const keptMerges = [...xml.matchAll(/<mergeCell ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"\/>/g)].filter((m) => Number(m[4]) <= 13).map((m) => m[1] + m[2] + ':' + (m[3] === 'I' ? 'J' : m[3]) + m[4]);
  const allMerges = [...keptMerges, ...merges];
  xml = xml
    .replace(/<sheetData>[\s\S]*<\/sheetData>/, () => `<sheetData>${[...top, ...out].join('')}</sheetData>`)
    .replace(/<dimension ref="[^"]*"/, `<dimension ref="A1:J${last}"`)
    .replace(/(<col [^>]*?max=")9("[^>]*>)/, '$110$2') // the template's last column width covers J too
    .replace(/<mergeCells[^>]*>[\s\S]*?<\/mergeCells>/, () => `<mergeCells count="${allMerges.length}">${allMerges.map((r) => `<mergeCell ref="${r}"/>`).join('')}</mergeCells>`);
  return { xml, totalRow };
}

/** The pie chart: the Total row's statuses (the template pointed at the first module row only). */
function fillChart(chart: string, sheetName: string, totalRow: number, total: Counts) {
  const ref = (range: string) => `'${esc(sheetName)}'!${range}`;
  const labels = BUCKETS.map((b) => BUCKET_LABEL[b]);
  const strCache = `<c:strCache><c:ptCount val="7"/>${labels.map((l, i) => `<c:pt idx="${i}"><c:v>${l}</c:v></c:pt>`).join('')}</c:strCache>`;
  const numCache = `<c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="7"/>${BUCKETS.map((b, i) => `<c:pt idx="${i}"><c:v>${total[b]}</c:v></c:pt>`).join('')}</c:numCache>`;
  return chart
    .replace(/<c:cat><c:strRef><c:f>[^<]*<\/c:f>[\s\S]*?<\/c:strRef><\/c:cat>/, () => `<c:cat><c:strRef><c:f>${ref('$D$14:$J$14')}</c:f>${strCache}</c:strRef></c:cat>`)
    .replace(/<c:val><c:numRef><c:f>[^<]*<\/c:f>[\s\S]*?<\/c:numRef><\/c:val>/, () => `<c:val><c:numRef><c:f>${ref(`$D$${totalRow}:$J$${totalRow}`)}</c:f>${numCache}</c:numRef></c:val>`)
    .replace(/<c:dLbls><c:showLegendKey val="0"\/><c:showVal val="0"\/>/, '<c:dLbls><c:numFmt formatCode="0;;;" sourceLinked="0"/><c:showLegendKey val="0"/><c:showVal val="1"/>'); // counts on the slices, none on empty ones
}

const relsOf = (part: string) => part.replace(/([^/]+)$/, '_rels/$1.rels');
const resolve = (from: string, target: string) => {
  if (target.startsWith('/')) return target.slice(1);
  const parts = from.split('/').slice(0, -1);
  for (const p of target.split('/')) { if (p === '..') parts.pop(); else if (p !== '.') parts.push(p); }
  return parts.join('/');
};

/** The template filled with one sheet per snapshot (oldest first, the newest one opens). Each sheet gets its own copy of
 *  the template's drawing and chart. */
export async function workbook(snaps: Snapshot[]): Promise<Buffer> {
  const tpl = template();
  const zip = await JSZip.loadAsync(fs.readFileSync(tpl.file));
  const wbXml = await zip.file('xl/workbook.xml')?.async('string');
  const rels = await zip.file('xl/_rels/workbook.xml.rels')?.async('string');
  const sheet = wbXml?.match(/<sheet [^>]*?name="([^"]+)"[^>]*?r:id="([^"]+)"[^>]*?\/>/);
  if (!wbXml || !rels || !sheet) throw new ReportError('The test report template is not a valid .xlsx workbook.');
  const target = rels.match(new RegExp(`Id="${sheet[2]}"[^>]*?Target="([^"]+)"|Target="([^"]+)"[^>]*?Id="${sheet[2]}"`));
  const sheetPath = `xl/${(target?.[1] ?? target?.[2] ?? '').replace(/^\/?xl\//, '')}`;
  const tplXml = await zip.file(sheetPath)?.async('string');
  if (!tplXml || !/Test Execution Summary/i.test(await zip.file('xl/sharedStrings.xml')?.async('string') ?? '')) {
    throw new ReportError('The test report template does not have the expected "Test Execution Summary" layout.');
  }

  // Two text styles for the filled cells (added at the end, the template's own styles stay as they are):
  // wrapped / top-left with a full border (tables) and with the box's border (Executive Summary).
  let styles = await zip.file('xl/styles.xml')!.async('string');
  const xfCount = Number(styles.match(/<cellXfs count="(\d+)"/)?.[1] ?? 0);
  const TEXT = String(xfCount), SUMMARY = String(xfCount + 1);
  const wrapXf = (border: number) => `<xf borderId="${border}" fillId="0" fontId="5" numFmtId="0" xfId="0" applyAlignment="1" applyBorder="1" applyFont="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf>`;
  styles = styles.replace(/<cellXfs count="\d+">([\s\S]*?)<\/cellXfs>/, (_m, inner) => `<cellXfs count="${xfCount + 2}">${inner}${wrapXf(4)}${wrapXf(1)}</cellXfs>`);
  zip.file('xl/styles.xml', styles);

  // The template's drawing (with the chart) hanging off its sheet.
  const sheetRels = await zip.file(relsOf(sheetPath))?.async('string') ?? '';
  const drawingTarget = sheetRels.match(/Type="[^"]*\/drawing"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Type="[^"]*\/drawing"/);
  const drawingPath = drawingTarget ? resolve(sheetPath, drawingTarget[1] ?? drawingTarget[2]) : '';
  const drawingXml = drawingPath ? await zip.file(drawingPath)?.async('string') : undefined;
  const drawingRels = drawingPath ? await zip.file(relsOf(drawingPath))?.async('string') ?? '' : '';
  const chartTarget = drawingRels.match(/Type="[^"]*\/chart"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Type="[^"]*\/chart"/);
  const chartPath = drawingPath && chartTarget ? resolve(drawingPath, chartTarget[1] ?? chartTarget[2]) : '';
  const chartXml = chartPath ? await zip.file(chartPath)?.async('string') : undefined;

  let types = await zip.file('[Content_Types].xml')!.async('string');
  let wbRels = rels;
  const sheetEntries: string[] = [];
  const override = (part: string, like: string) => {
    const ct = types.match(new RegExp(`<Override ContentType="([^"]+)" PartName="/${like.replace(/[.[\]]/g, '\\$&')}"/>`))?.[1]
      ?? types.match(new RegExp(`<Override PartName="/${like.replace(/[.[\]]/g, '\\$&')}" ContentType="([^"]+)"/>`))?.[1];
    if (ct && !types.includes(`PartName="/${part}"`)) types = types.replace('</Types>', `<Override ContentType="${ct}" PartName="/${part}"/></Types>`);
  };

  snaps.forEach((s, i) => {
    const name = sheetNameOf(s);
    let { xml, totalRow } = fillSheet(tplXml, s, TEXT, SUMMARY);
    xml = xml.replace(/\stabSelected="[^"]*"/g, '');
    if (i === snaps.length - 1) xml = xml.replace(/<sheetView /, '<sheetView tabSelected="1" ');
    if (i === 0) {
      zip.file(sheetPath, xml);
      if (chartPath && chartXml) zip.file(chartPath, fillChart(chartXml, name, totalRow, s.total));
      sheetEntries.push(sheet[0].replace(`name="${sheet[1]}"`, `name="${esc(name)}"`).replace(/sheetId="\d+"/, 'sheetId="1"'));
      return;
    }
    // Sheet k: copies of the sheet, its drawing and its chart, linked to each other.
    const k = i + 1;
    const dir = sheetPath.replace(/[^/]+$/, '');
    const part = `${dir}report${k}.xml`;
    zip.file(part, xml);
    override(part, sheetPath);
    if (drawingPath && drawingXml) {
      const dPart = drawingPath.replace(/[^/]+$/, `report-drawing${k}.xml`);
      zip.file(dPart, drawingXml);
      override(dPart, drawingPath);
      zip.file(relsOf(part), sheetRels.replace(drawingTarget![1] ?? drawingTarget![2], `../${dPart.split('/').slice(-2).join('/')}`));
      if (chartPath && chartXml) {
        const cPart = chartPath.replace(/[^/]+$/, `report-chart${k}.xml`);
        zip.file(cPart, fillChart(chartXml, name, totalRow, s.total));
        override(cPart, chartPath);
        zip.file(relsOf(dPart), drawingRels.replace(chartTarget![1] ?? chartTarget![2], `../${cPart.split('/').slice(-2).join('/')}`));
        const chartRels = zip.file(relsOf(chartPath));
        if (chartRels) zip.file(relsOf(cPart), chartRels.async('string')); // colours / style parts of the chart
      }
    }
    const rid = `rIdReport${k}`;
    wbRels = wbRels.replace('</Relationships>', `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${part.replace(/^xl\//, '')}"/></Relationships>`);
    sheetEntries.push(`<sheet state="visible" name="${esc(name)}" sheetId="${k}" r:id="${rid}"/>`);
  });

  // Excel recalculates the formulas when the file is opened; the newest sheet is the one that opens.
  const bookViews = `<bookViews><workbookView activeTab="${snaps.length - 1}"/></bookViews>`;
  let wb = wbXml.replace(/<sheets>[\s\S]*?<\/sheets>/, `<sheets>${sheetEntries.join('')}</sheets>`)
    .replace(/<calcPr\/>|<calcPr([^>]*)\/>/, (_m, a = '') => `<calcPr${a.replace(/\s*fullCalcOnLoad="[^"]*"/, '')} fullCalcOnLoad="1"/>`);
  wb = /<bookViews>/.test(wb) ? wb.replace(/<bookViews>[\s\S]*?<\/bookViews>/, bookViews) : wb.replace('<sheets>', `${bookViews}<sheets>`);
  zip.file('xl/workbook.xml', wb);
  zip.file('xl/_rels/workbook.xml.rels', wbRels);
  zip.file('[Content_Types].xml', types);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

const clean = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '');
function fileNameOf(s: Snapshot, suffix = '') {
  const raw = clean(s.name.replace(/\.xlsx$/i, ''));
  const groups = clean(joinNames(s.scope.names));
  return `${raw || `${groups ? `${groups} ` : `${project.projectName()} `}Test Report ${s.reportDate}${suffix}`}.xlsx`;
}

/** body.sprintBugs: the Defect Summary gets every Bug ticket of that Jira sprint the report does not list yet (open ones
 *  first, then by key), and the defect totals count them. Without it the snapshot stays as it is. */
async function withSprintBugs(s: Snapshot, sprint?: string): Promise<Snapshot> {
  const name = String(sprint ?? '').trim();
  if (!name) return s;
  let bugs;
  try { bugs = (await bugsWithSprint()).bugs; } catch (e) { throw new ReportError(`Could not read the Jira board: ${(e as Error).message}`, 502); }
  const mine = bugs.filter((b) => b.sprint.toLowerCase() === name.toLowerCase() && !isCancelled(b));
  if (!mine.length) throw new ReportError(`No Bug tickets found for the Jira sprint "${name}".`, 404);
  const have = new Set(s.defects.map((d) => d.defectId));
  const keyNum = (k: string) => Number(k.split('-').pop());
  const added: SnapDefect[] = mine.filter((b) => !have.has(b.key)).sort((a, b) => keyNum(a.key) - keyNum(b.key)).map((b) => {
    const open = b.statusCategory !== 'done';
    return {
      defectId: b.key, description: clip(b.summary.trim(), 220), reportedAt: b.created ? new Date(b.created).toISOString() : '', status: b.status,
      assignee: b.assignee, resolvedAt: open || !(b.resolved || b.updated) ? '' : new Date(b.resolved || b.updated).toISOString(), open, change: '' as const,
    };
  });
  const defects = [...s.defects, ...added].sort((a, b) => Number(b.open) - Number(a.open));
  const all = new Map(s.allDefects.map((d) => [d.defectId, d]));
  for (const d of added) all.set(d.defectId, { defectId: d.defectId, status: d.status, open: d.open });
  const allDefects = [...all.values()];
  return { ...s, defects, allDefects, defectTotals: { total: allDefects.length, open: allDefects.filter((d) => d.open).length } };
}

/** The current state as a sheet, not saved (the dialog's "Download draft"). */
export async function buildReport(body: ReportInput): Promise<{ buffer: Buffer; fileName: string }> {
  const s = await withSprintBugs(snapshotOf(await facts(body), body), body.sprintBugs);
  return { buffer: await workbook([s]), fileName: fileNameOf(s, ' (draft)') };
}

/** Generate & lock: saves today's report (one per date) and closes its period. */
export async function lockReport(body: ReportInput) {
  template(); // fail before saving when the template is missing
  const f = await facts(body);
  const today = reportOn(f.reportDate);
  if (today) throw new ReportError(`The report for ${mdy(f.reportDate)} was already generated and locked at ${when(today.snap.periodTo)}. Results after that go into the next day's report.`, 409);
  const s = await withSprintBugs(snapshotOf(f, body), body.sprintBugs);
  const id = insertReport(s);
  return { id, reportDate: s.reportDate, periodFrom: s.periodFrom, periodTo: s.periodTo };
}

/** One locked report as a workbook with its own sheet. */
export async function exportReport(id: number) {
  const r = getReport(id);
  if (!r) throw new ReportError('Report not found.', 404);
  return { buffer: await workbook([byTicket(r.snap)]), fileName: fileNameOf(r.snap) };
}

/** A locked report with its saved facts, for the History view. */
export function reportDetail(id: number) {
  const r = getReport(id);
  if (!r) throw new ReportError('Report not found.', 404);
  const prev = r.snap.previous ? getReport(r.snap.previous.id) : null;
  return { id: r.id, ...byTicket(r.snap), sheetName: sheetNameOf(r.snap), corrections: r.corrections.map(({ texts: _t, ...c }) => c), dateCorrections: dateCorrections(r.id), defectAdditions: defectAdditions(r.id), changes: prev ? diffCases(prev.snap.cases, r.snap.cases) : [] };
}

/** Fix the wording of a locked report (Executive Summary / Bottlenecks); the numbers stay as they were locked. */
/** Re-file a locked report under another date (reason required; the original date stays in the history). */
export function correctReportDate(id: number, body: { reason?: string; reportDate?: string }) {
  const r = getReport(id);
  if (!r) throw new ReportError('Report not found.', 404);
  const reason = String(body.reason ?? '').trim();
  if (!reason) throw new ReportError('Give the reason for the correction.');
  const to = body.reportDate;
  if (!isDay(to)) throw new ReportError('Give the new date as YYYY-MM-DD.');
  if (to > dayOf(new Date())) throw new ReportError('The date cannot be in the future.');
  if (to === r.snap.reportDate) throw new ReportError('The report already has that date.');
  const other = reportOn(to);
  if (other && other.id !== id) throw new ReportError(`There is already a report for ${mdy(to)}.`, 409);
  insertDateCorrection(id, clip(reason, 500), r.snap.reportDate, to);
  return reportDetail(id);
}

/** Add Jira bug tickets the report missed (the board's Bug tickets not linked to a test case) to a locked report's Defect Summary.
 *  keys: only these tickets; default all of the board's Bug tickets not in the report yet. Appended as a logged correction. */
export async function addReportDefects(id: number, body: { reason?: string; keys?: string[] }) {
  const r = getReport(id);
  if (!r) throw new ReportError('Report not found.', 404);
  const reason = String(body.reason ?? '').trim();
  if (!reason) throw new ReportError('Give the reason for the correction.');
  let bugs;
  try { bugs = (await boardBugs()).issues; } catch (e) { throw new ReportError(`Could not read the Jira board: ${(e as Error).message}`, 502); }
  const have = new Set(r.snap.allDefects.map((d) => d.defectId));
  const only = Array.isArray(body.keys) && body.keys.length ? new Set(body.keys.map((k) => String(k).toUpperCase())) : null;
  const to = r.snap.periodTo;
  const added: SnapDefect[] = bugs.filter((i) => !have.has(i.key) && (!only || only.has(i.key)) && (!i.created || new Date(i.created) <= new Date(to))).map((i) => {
    const open = i.statusCategory !== 'done';
    return {
      defectId: i.key, description: clip(i.summary, 220), reportedAt: i.created ? new Date(i.created).toISOString() : '', status: i.status,
      assignee: i.assignee, resolvedAt: open ? '' : new Date(i.resolved || i.updated || to).toISOString(), open, change: '' as const,
    };
  });
  if (!added.length) throw new ReportError('Every Jira bug ticket on the board is already in this report.', 409);
  insertDefectAddition(id, clip(reason, 500), added);
  return reportDetail(id);
}

export function correctReport(id: number, body: { reason?: string; summary?: string; bottlenecks?: Bottleneck[] }) {
  const r = getReport(id);
  if (!r) throw new ReportError('Report not found.', 404);
  const reason = String(body.reason ?? '').trim();
  if (!reason) throw new ReportError('Give the reason for the correction.');
  const summary = String(body.summary ?? r.snap.summary).trim();
  if (!summary) throw new ReportError('The Executive Summary cannot be empty.');
  insertCorrection(id, clip(reason, 500), { summary: clip(summary, 20000), bottlenecks: Array.isArray(body.bottlenecks) ? cleanBottlenecks(body.bottlenecks) : r.snap.bottlenecks });
  return reportDetail(id);
}
