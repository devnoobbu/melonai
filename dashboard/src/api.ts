import { withProject } from './project';

export interface TestCase {
  id: string; module: string; feature: string; name: string; description: string;
  preconditions: string; test_data: string; steps: string; expected: string;
  priority: string; requirement_ids: string; notes: string; environment: string; defect_ids: string; updated_at: string | null;
  automated: boolean; locked: boolean; group_ids: number[];
  last_status: string | null; last_run_id: number | null; last_run_at: string | null;
  last_duration_ms: number | null; last_error: string | null; last_comment: string | null; overridden: number; reviewed: number; auto_status: string | null;
  reg_status: string | null; reg_no: number | null; // latest regression result (information only, never the case's SIT status)
  flips: number; // Pass↔Fail changes in the last 10 SIT results (server/insights.ts); 2+ = flaky
}
export const FLAKY_FLIPS = 2;
export const isFlaky = (c: { flips?: number }) => (c.flips ?? 0) >= FLAKY_FLIPS;

/** The editable text of a test case, in the order the editor shows it (labels match server/cases.ts). */
export const CASE_FIELD_LABELS = {
  name: 'Test case name', module: 'Module', feature: 'Feature / sub-module', priority: 'Priority',
  description: 'Description', preconditions: 'Pre-conditions', environment: 'Environment / platform / app version',
  test_data: 'Test data', steps: 'Test steps', expected: 'Expected result',
  requirement_ids: 'Requirement IDs', defect_ids: 'Defect IDs', notes: 'Notes / comments',
} as const;
export type CaseFields = Record<keyof typeof CASE_FIELD_LABELS, string>;
export const caseFields = (t?: Partial<TestCase>): CaseFields =>
  Object.fromEntries(Object.keys(CASE_FIELD_LABELS).map((k) => [k, String((t as any)?.[k] ?? (k === 'priority' ? 'Medium' : ''))])) as CaseFields;

/** A group (tag) of test cases, e.g. "Sprint 1". count = test cases in it (trashed ones left out). */
export interface CaseGroup { id: number; name: string; created_at: string; count: number }

/** "Sprint 1", "Sprint 1 and Sprint 2", "Sprint 1, Sprint 2 and Sprint 3" (same as server/groups.ts). */
export const joinNames = (names: string[]) =>
  names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

export interface TrashedCase { id: string; module: string; feature: string; name: string; priority: string; reason: string; deleted_at: string }

export interface Run {
  id: number; started_at: string; finished_at: string | null; status: string; scope: string;
  headed: number; error: string | null; total: number; passed: number; failed: number; blocked: number; not_run: number;
  review_status: 'queued' | 'running' | 'done' | 'failed' | null;
}

/** Settings → Automation (server/automation-settings.ts). */
export interface AutomationSettings {
  loginRetry: boolean; loginRetryWaitMin: number; loginRetryMax: number;
  autoReview: boolean; autoFix: boolean; maxMinutes: number; maxAttempts: number; rerunAfterFix: boolean; model: string;
  readyPassPct: number; readyMaxHigh: number; readyAcPct: number; readyRunAgeH: number;
  scheduleOn: boolean; scheduleTrack: 'sit' | 'regression' | 'e2e' | 'sanity' | 'uam'; scheduleTime: string; scheduleDays: number[]; webhookUrl: string;
  nextScheduledRun?: string | null; // read only
}
export interface KnowledgeDoc { id: string; name: string; ext: string; size: number; description: string; uploadedAt: string; file: string; text: string | null; textError?: string; usedFor: string[] }
export type KnowledgePreview =
  | { kind: 'native' }
  | { kind: 'sheets'; sheets: { name: string; rows: string[][]; more: number }[] }
  | { kind: 'markdown' | 'text'; content: string; truncated: boolean; note?: string }
  | { kind: 'none'; note: string };
export interface JiraDraft { projectKey: string; summary: string; description: string; priority: string; hasScreenshot: boolean }
export type Level = 'red' | 'yellow' | 'green';
export interface Readiness {
  verdict: Level;
  checks: { label: string; level: Level; detail: string; where: string }[];
  numbers: { cases: number; passed: number; passPct: number; highBugs: number; bugs: number; acTotal: number; acCovered: number; flaky: number; lastRunAt: string | null };
}
export type BackupPart = 'database' | 'knowledge' | 'screenshots' | 'exports' | 'aiChats' | 'passwords';
export interface BackupSettings {
  localDir: string; copyDir: string; googleDir: string; include: Record<BackupPart, boolean>;
  schedule: 'off' | 'daily' | 'weekly'; time: string; weekday: number; keep: number;
}
/** Google Drive for Desktop on this laptop: installed, its My Drive folder ('' = not signed in / not running), the folder in use. */
export interface GoogleDriveStatus { installed: boolean; myDrive: string; suggested: string; available: boolean; count: number; download: string }
export interface BackupStatus {
  settings: BackupSettings; sizes: Partial<Record<BackupPart, number>>; running: boolean; nextRun: string | null;
  last: { at: string; ok: boolean; file: string; error: string; trigger: string; copyError: string; googleError: string } | null;
  backups: { name: string; size: number; createdAt: string; inCopy: boolean; inGoogle: boolean }[]; googleOnly: number; google: GoogleDriveStatus;
}
export type ReviewVerdict = 'app-bug' | 'automation-fixed' | 'automation-not-fixed' | 'environment' | 'unsure';
export interface ReviewCase { id: string; verdict: ReviewVerdict; reason: string; evidence: string; fix: string; verified: string; suggestion: string }
/** The auto-review of one run (server/auto-review.ts). */
export interface AutoReview {
  run_id: number; status: 'queued' | 'running' | 'done' | 'failed'; autofix: boolean;
  requested_at: string; started_at: string | null; finished_at: string | null; conv_id: string | null;
  summary: string; cases: ReviewCase[]; changed_files: string[]; diff: string; denied: { tool: string; detail: string }[];
  cost_usd: number | null; error: string | null; rerun: string | null;
}

export interface RunResult {
  run_id: number; test_case_id: string; status: string; duration_ms: number | null;
  error: string | null; screenshot: string | null; trace?: string | null; name?: string; module?: string;
}

export interface Bug {
  id: string; runId: number; foundAt: string | null; module: string; title: string; description: string; scenario: string;
  environment: string; testData: string; steps: string[]; expected: string; actual: string; observed: string;
  screenshot: string | null; body: string;
  aiText: string; status: string; overridden: boolean; comment: string; filed: boolean;
  jiraKey: string | null; jiraUrl: string | null;
}

export interface Issue {
  id: number; test_case_id: string; kind: 'Bug' | 'Blocked'; status: 'Open' | 'Resolved' | 'Reclassified';
  first_run_id: number | null; first_seen_at: string; last_run_id: number | null; last_seen_at: string;
  occurrences: number; reopen_count: number; resolved_run_id: number | null; resolved_at: string | null; resolution: string | null;
  summary: string; filed_at: string | null; module: string | null; feature: string | null; name: string | null;
}

export interface TimelineItem {
  type: string; at: string; runId: number | null; kind: string | null; status: string | null;
  detail: string; screenshot: string | null; from: string | null; seq: number;
}

export interface ExportSettings { executedBy: string; automationFootprint: boolean; rtmRemarks: boolean }
export interface JiraSettings {
  configured: boolean; url: string; email: string; tokenSet: boolean; tokenHint: string;
  boardId: string; boardName: string; jql: string; acField: string;
}
export type JiraSettingsInput = Partial<Omit<JiraSettings, 'configured' | 'tokenSet' | 'tokenHint'>> & { token?: string; clearToken?: boolean };
export interface JiraBoard { id: string; name: string; type: string; project: string }
export interface JiraIssue {
  key: string; url: string; summary: string; type: string; status: string; statusCategory: string; priority: string;
  assignee: string; labels: string[]; updated: string; description: string; acceptance: string;
}
export interface JiraIssueList { boardId: string; boardName: string; jql: string; total: number; truncated: boolean; issues: JiraIssue[]; groups?: JiraSprintGroup[] | null }
/** A sprint (state active / future / closed) or the backlog (state "backlog") of a scrum board, issues in Jira rank order. */
export interface JiraSprintGroup { id: string; name: string; state: string; goal: string; startDate: string; endDate: string; total: number; truncated: boolean; issues: JiraIssue[] }

export interface Story { code: string; title: string; modules: string[]; total: number; passed: number; failed: number; blocked: number; notRun: number }
export interface DailyReport {
  from: string; to: string; overall: string;
  stories: { code: string; text: string }[];
}

export interface UserStorySummary {
  code: string; title: string; written: boolean; status: string | null; updatedAt: string | null; modules: string[];
  total: number; passed: number; failed: number; blocked: number; notRun: number; acTotal: number; acCovered: number; sprints: SprintEntry[]; jiraKey?: string;
  /** Set on a ticket story (e.g. PROJ-212): the story whose AC numbers it continues (PROJ-28). */
  parentCode?: string;
  /** The code(s) in the Jira ticket's title (SL-004; several tickets can share one), and older story codes of this row (SL-007). */
  brdCode?: string; aliases?: string;
  /** The test cases that belong to this row. */
  caseIds?: string[];
}
/** One step of a story's sprint trail: set by hand or followed from the Jira board. */
export interface SprintEntry { sprint: string; carried: boolean; from?: string; at: string; by: 'board' | 'hand' }
export interface Sprint { name: string; state: string; startDate: string; endDate: string }
export interface StoryCaseRef { id: string; name: string; status: string | null; result: string; stale?: boolean }
export interface UserStory {
  code: string; title: string; written: boolean; story: string; in_scope: string; out_scope: string; notes: string; source: string;
  status: string; createdAt: string | null; updatedAt: string | null; sprints: SprintEntry[]; jira_key?: string; brd_code?: string; aliases?: string;
  parentCode?: string; tickets?: { code: string; jiraKey: string; title: string }[];
  criteria: { n: number; text: string; addedAt: string; changedAt: string | null; addedSprint: string | null; changedSprint: string | null; cases: StoryCaseRef[] }[];
  uncovered: number[];
  cases: (StoryCaseRef & { module: string; updatedAt: string | null; acs: number[]; unknownAcs: number[] })[];
  history: { field: string; old_value: string | null; new_value: string | null; reason: string; at: string; sprint: string | null }[];
}
export interface UserStoryInput {
  title: string; story: string; criteria: { n?: number; text: string }[]; in_scope: string; out_scope: string; notes: string; source: string; status: string; jira_key: string; parent_code: string; brd_code: string;
  sprints: { sprint: string; carried: boolean }[];
}

export interface ImportPreview {
  fileName: string; dryRun: boolean;
  added: { id: string; module: string; name: string }[];
  skipped: { id: string; name: string; reason: string }[];
}
/** The uploaded workbook was rejected; nothing was imported. */
export class ImportRejected extends Error {
  constructor(message: string, public problems: string[]) { super(message); }
}

export interface TestDataItem { id: number; category: string; label: string; value: string; secret: string; env: string; secret_env: string; notes: string; updated_at: string }
/** secret: left out = keep the current one, "" = remove it. */
export interface TestDataInput { category: string; label: string; value: string; secret: string; env: string; secret_env: string; notes: string }

/** Regression track (server/regression.ts): its own runs (Regression #n), latest status per case and issues. */
export interface RegressionRun extends Run { reg_no: number }
export interface RegressionCase {
  id: string; module: string; feature: string; name: string; priority: string;
  run_id: number | null; reg_no: number | null; run_at: string | null; auto_status: string | null; status: string | null; detail: string | null;
  duration_ms: number | null; overridden: boolean; screenshot: string | null; jira_key: string | null;
  in_suite: boolean; automated: boolean; locked: boolean; open_issues: ('Bug' | 'Blocked')[];
}
export interface RegressionIssue extends Issue { first_reg_no: number | null; last_reg_no: number | null; resolved_reg_no: number | null; jira_key: string | null }
export interface RegressionOverview {
  group: { id: number; name: string }; suite: { members: number; runnable: number };
  runs: RegressionRun[]; cases: RegressionCase[]; issues: RegressionIssue[];
}
export type RegressionChange = 'regression' | 'fixed' | 'blocked' | 'unblocked' | 'new' | 'still-failing';
export interface RegressionReport {
  run: { id: number; reg_no: number; started_at: string; finished_at: string | null; status: string; scope: string; headed: number; error: string | null; durationMs: number | null };
  totals: { total: number; passed: number; failed: number; blocked: number; notRun: number; pending: number };
  executed: number; passRate: number | null;
  modules: { module: string; total: number; passed: number; failed: number; blocked: number; notRun: number }[];
  previous: { id: number; regNo: number; startedAt: string } | null;
  changes: { id: string; name: string; module: string; from: string | null; to: string; kind: RegressionChange }[];
  issueEvents: { id: string; kind: string; type: string; detail: string }[];
  results: { id: string; name: string; module: string; feature: string; priority: string; status: string; auto_status: string; detail: string | null; duration_ms: number | null; screenshot: string | null; overridden: boolean }[];
}
export interface RegressionTimelineItem extends TimelineItem { regNo: number | null }

/** E2E tab (server/e2e.ts): end-to-end scenarios (E2E-001...), kept apart from the test cases, with their own runs. */
export interface E2eCheck { name: string; status: string; detail?: string; knownIssue?: string }
export interface E2eStage { seq: number; name: string; status: string; detail: string; known_issue: string; checks: E2eCheck[]; duration_ms: number | null }
export interface E2eScenarioFields {
  title: string; area: string; objective: string; preconditions: string; test_data: string; stages: string; stage_cases: string; expected: string;
  stories: string; known_issues: string; priority: string; notes: string; enabled: boolean;
}
export interface E2eScenario extends E2eScenarioFields {
  id: string; created_at: string; updated_at: string; automated: boolean;
  run_id: number | null; e2e_no: number | null; run_at: string | null; last_status: string | null; last_error: string | null;
  duration_ms: number | null; screenshot: string | null; stages_result: E2eStage[];
}
export interface E2eRun extends Omit<Run, 'review_status'> { e2e_no: number }
export interface E2eOverview { runs: E2eRun[]; scenarios: E2eScenario[]; automated: number }
export interface E2eRunReport {
  run: { id: number; e2e_no: number; started_at: string; finished_at: string | null; status: string; scope: string; headed: number; error: string | null };
  results: { id: string; title: string | null; area: string | null; status: string; error: string | null; duration_ms: number | null; screenshot: string | null; stages: E2eStage[] }[];
}
export interface E2eScenarioRun { run_id: number; e2e_no: number; started_at: string; status: string; error: string | null; duration_ms: number | null; screenshot: string | null; stages: E2eStage[] }
export interface E2eChange { field: string; old_value: string | null; new_value: string | null; reason: string; at: string }
/** The scenario suites with their own tab: E2E (/api/e2e, E2E-001...) and Sanity (/api/sanity, SAN-001...). Same API shape. */
export type SuiteKey = 'e2e' | 'sanity';

export interface RunProgress { total: number; done: number; current: string[]; etaMs: number }
export interface RunChanges { previousRunId: number | null; newlyFailing: string[]; newlyFixed: string[]; newCases: string[]; slower: { id: string; was: number; now: number }[] }
export interface RunDetail extends Run { log: string; results: RunResult[]; progress: RunProgress | null; changes: RunChanges | null }
export interface HistoryItem extends RunResult { started_at: string; run_status: string }

export interface Scenario { id: string; title: string; description: string; requirement: string; priority: string; preconditions: string; expected: string }
/** A kept Test Case export; counts = cases per Status value in the file (Passed, Failed, Blocked, Not Started). */
export interface CaseExport { id: number; file_name: string; group_names: string; cases: number; counts: Record<string, number>; created_at: string }
export interface ScenarioSetSummary { id: number; name: string; group_names: string; source: string; count: number; created_at: string; updated_at: string }
export interface ScenarioSet extends Omit<ScenarioSetSummary, 'count'> {
  group_ids: number[]; project_name: string; project_description: string; doc_date: string; created_by: string; reviewed_by: string; rows: Scenario[];
}
export type ScenarioSetInput = Partial<Pick<ScenarioSet, 'name' | 'project_name' | 'project_description' | 'doc_date' | 'created_by' | 'reviewed_by' | 'rows'>>;

export interface RtmPlan {
  template: { name: string; uploadedAt: string }; rows: number; mapped: number; cases: number;
  noCases: string[]; notInRtm: { code: string; cases: string }[]; unlinked: string[]; remarks: boolean; prompt: { system: string; text: string };
}
export interface RtmExport { id: number; file_name: string; template_name: string; mapped: number; cases: number; levels: Record<string, number>; worded: boolean; created_at: string }
export interface RtmSummary { worded: number; featureLines: number; dropped: number; filledIn: number; wordingUnreadable: boolean }

/** The filled RTM workbook (POST, so Claude's reply can travel in the body) and what was filled. */
async function rtmExport(b: { name: string; wording: string }) {
  const res = await fetch('/api/rtm/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
  const name = decodeURIComponent(res.headers.get('content-disposition')?.match(/filename\*=UTF-8''([^;]+)/)?.[1] ?? 'Requirements Traceability Matrix.xlsx');
  const summary = JSON.parse(decodeURIComponent(res.headers.get('x-rtm-summary') ?? '%7B%7D')) as RtmSummary;
  return { blob: await res.blob(), name, summary };
}

export interface ReportInfo { projectName: string; testLead: string; phase: string; plannedStart: string; plannedEnd: string; status?: string; actualStart?: string; actualEnd?: string }
export interface ReportBottleneck { bottleneck: string; impact: string; recommendation: string }
type ReportCounts = { notStarted: number; passed: number; failed: number; blocked: number; inProgress: number; retest: number; deferred: number };
export type ReportBucket = keyof ReportCounts;
export type ReportChangeKind = 'regression' | 'fixed' | 'blocked' | 'unblocked' | 'retest' | 'executed' | 'other' | 'added' | 'removed';
export interface ReportChange { id: string; name: string; module: string; from: ReportBucket | null; to: ReportBucket | null; kind: ReportChangeKind }
export interface ReportPlan {
  template: { name: string; uploadedAt: string }; reportDate: string; period: { from: string; to: string };
  previous: { id: number; reportDate: string; lockedAt: string; bottlenecks: ReportBottleneck[] } | null;
  lockedToday: { id: number; lockedAt: string } | null;
  cases: number; executed: number; totals: ReportCounts; sprint: string; carriedOver: number;
  modules: (ReportCounts & { module: string; executed: number })[]; defects: { total: number; open: number; shown: number; closedInPeriod: number };
  executedInPeriod: number; changes: ReportChange[]; activity: { created: string[]; edited: string[]; storiesNew: string[]; storiesChanged: string[] };
  statuses: string[]; suggestedStatus: string; statusWhy: string; actualStart: string; lastExecution: string; testLead: string;
  summary: string; bottlenecks: ReportBottleneck[]; prompt: { system: string; text: string };
}
export interface ReportRequest { groupIds: number[]; name?: string; reportDate?: string; info?: Partial<ReportInfo>; summary?: string; bottlenecks?: ReportBottleneck[] }
/** A locked daily report in the History list. */
export interface LockedReportSummary {
  id: number; reportDate: string; periodFrom: string; periodTo: string; scope: string[]; cases: number; executed: number; totals: ReportCounts;
  executedInPeriod: number; openDefects: number; status: string; corrections: number; changes: number | null;
}
export interface LockedReportDefect { defectId: string; description: string; reportedAt: string; status: string; assignee: string; resolvedAt: string; open: boolean; change: '' | 'New' | 'Changed' | 'Closed'; was?: string }
export interface LockedReport {
  id: number; reportDate: string; periodFrom: string; periodTo: string; sheetName: string;
  scope: { groupIds: number[]; names: string[] }; previous: { id: number; reportDate: string } | null;
  modules: { module: string; counts: ReportCounts }[]; total: ReportCounts; cases: { id: string }[];
  executedInPeriod: { id: string; status: string }[]; defects: LockedReportDefect[]; defectTotals: { total: number; open: number };
  info: ReportInfo & { status: string; actualStart: string; actualEnd: string };
  summary: string; bottlenecks: ReportBottleneck[]; changes: ReportChange[];
  corrections: { id: number; at: string; reason: string }[];
  dateCorrections: { id: number; at: string; reason: string; from: string; to: string }[];
  defectAdditions: { id: number; at: string; reason: string; keys: string[] }[];
}
export interface ReportSide { id: number; reportDate: string; periodTo: string; cases: number; executed: number; totals: ReportCounts; openDefects: number; scope: string[] }
export interface ReportComparison { older: ReportSide; newer: ReportSide; changes: ReportChange[]; defects: { defectId: string; from: string | null; to: string; open: boolean }[] }

/** The filled Test Report workbook (POST: the dialog's texts travel in the body). */
async function reportExport(b: ReportRequest) {
  const res = await fetch('/api/test-report/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
  const name = decodeURIComponent(res.headers.get('content-disposition')?.match(/filename\*=UTF-8''([^;]+)/)?.[1] ?? 'Test Report.xlsx');
  return { blob: await res.blob(), name };
}

export interface TestDataRow { id: string; description: string; responsibility: string; period: string; reset: string; archive: string }
export interface TestDataPlan { template: { name: string; uploadedAt: string }; categories: { name: string; count: number }[]; rows: TestDataRow[] }
export interface TestDataRequest { categories: string[]; name?: string; rows?: TestDataRow[]; info?: { projectName: string; projectDescription: string; preparedBy: string; reviewedBy: string } }

/** The filled Test Data Document workbook (POST: the dialog's edited rows travel in the body). */
async function testDataExport(b: TestDataRequest) {
  const res = await fetch('/api/test-data-export/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
  const name = decodeURIComponent(res.headers.get('content-disposition')?.match(/filename\*=UTF-8''([^;]+)/)?.[1] ?? 'Test Data.xlsx');
  return { blob: await res.blob(), name };
}

export interface DefectTrackerBug { key: string; summary: string; status: string; priority: string; sprint: string; url: string }
export type DefectMap = Record<string, string>;
export interface DefectTrackerPlan {
  template: { name: string; uploadedAt: string }; sprints: { name: string; count: number; cancelled: number }[]; cancelled: number;
  bugs: DefectTrackerBug[]; lists: { statuses: string[]; severities: string[]; priorities: string[] };
  defaults: { statusMap: DefectMap; severityMap: DefectMap; priorityMap: DefectMap };
}
export interface DefectTrackerRequest { sprints: string[]; name?: string; statusMap?: DefectMap; severityMap?: DefectMap; priorityMap?: DefectMap; browser?: string; os?: string }

/** The filled Defect Tracker workbook (POST: the dialog's mappings travel in the body). */
async function defectTrackerExport(b: DefectTrackerRequest) {
  const res = await fetch('/api/defect-tracker/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
  const name = decodeURIComponent(res.headers.get('content-disposition')?.match(/filename\*=UTF-8''([^;]+)/)?.[1] ?? 'Defect Tracker.xlsx');
  return { blob: await res.blob(), name };
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? res.statusText);
  return body as T;
}

const post = (url: string, body?: unknown) =>
  req<any>(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

export const api = {
  testCases: () => req<TestCase[]>('/api/test-cases'),
  setLocked: (ids: string[], locked: boolean) => req<any>('/api/test-cases/locked', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids, locked }) }),
  updateCase: (id: string, fields: Partial<CaseFields>, reason: string) => req<{ changed: string[] }>(`/api/test-cases/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fields, reason }) }),
  createCase: (fields: CaseFields, reason: string) => post('/api/test-cases', { fields, reason }) as Promise<{ id: string }>,
  groups: () => req<CaseGroup[]>('/api/groups'),
  createGroup: (name: string) => post('/api/groups', { name }) as Promise<{ id: number; name: string }>,
  renameGroup: (id: number, name: string) => req<any>(`/api/groups/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) }),
  deleteGroup: (id: number) => req<any>(`/api/groups/${id}`, { method: 'DELETE' }),
  assignGroups: (ids: string[], groupIds: number[], remove = false) => post('/api/groups/assign', { ids, groupIds, remove }) as Promise<{ changed: number }>,
  exportUrl: (groupIds: number[], name: string) => {
    const q = new URLSearchParams();
    if (groupIds.length) q.set('groups', groupIds.join(','));
    if (name.trim()) q.set('name', name.trim());
    return '/api/export' + (q.toString() ? `?${q}` : '');
  },
  caseExports: () => req<CaseExport[]>('/api/case-exports'),
  caseExportUrl: (id: number) => `/api/case-exports/${id}/file`,
  scenarioSets: () => req<ScenarioSetSummary[]>('/api/test-scenarios'),
  scenarioSet: (id: number) => req<ScenarioSet>(`/api/test-scenarios/${id}`),
  scenarioPrompt: (groupIds: number[]) => post('/api/test-scenarios/prompt', { groupIds }) as Promise<{ system: string; text: string; stories: string[] }>,
  generateScenarios: (groupIds: number[], name: string, wording = '') => post('/api/test-scenarios/generate', { groupIds, name, wording }) as Promise<ScenarioSet>,
  saveScenarioSet: (id: number, b: ScenarioSetInput) => req<ScenarioSet>(`/api/test-scenarios/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }),
  deleteScenarioSet: (id: number) => req<any>(`/api/test-scenarios/${id}`, { method: 'DELETE' }),
  scenarioExportUrl: (id: number) => `/api/test-scenarios/${id}/export`,
  rtmPlan: () => req<RtmPlan>('/api/rtm/plan'),
  rtmExport,
  rtmExports: () => req<RtmExport[]>('/api/rtm-exports'),
  rtmExportUrl: (id: number) => `/api/rtm-exports/${id}/file`,
  reportPlan: (b: ReportRequest) => post('/api/test-report/plan', b) as Promise<ReportPlan>,
  reportExport,
  reportLock: (b: ReportRequest) => post('/api/test-report/lock', b) as Promise<{ id: number; reportDate: string; periodFrom: string; periodTo: string }>,
  lockedReports: () => req<LockedReportSummary[]>('/api/test-reports'),
  lockedReport: (id: number) => req<LockedReport>(`/api/test-reports/${id}`),
  compareReports: (a: number, b: number) => req<ReportComparison>(`/api/test-reports/compare?a=${a}&b=${b}`),
  correctReport: (id: number, b: { reason: string; summary: string; bottlenecks: ReportBottleneck[] }) => post(`/api/test-reports/${id}/corrections`, b) as Promise<LockedReport>,
  addReportDefects: (id: number, b: { reason: string; keys?: string[] }) => post(`/api/test-reports/${id}/defects`, b) as Promise<LockedReport>,
  correctReportDate: (id: number, b: { reason: string; reportDate: string }) => post(`/api/test-reports/${id}/date`, b) as Promise<LockedReport>,
  lockedReportUrl: (id: number) => `/api/test-reports/${id}/export`,
  testDataPlan: (categories: string[]) => post('/api/test-data-export/plan', { categories }) as Promise<TestDataPlan>,
  testDataExport,
  defectTrackerPlan: () => req<DefectTrackerPlan>('/api/defect-tracker/plan'),
  defectTrackerExport,
  history: (id: string) => req<HistoryItem[]>(`/api/test-cases/${id}/history`),
  bugs: () => req<Bug[]>('/api/bugs'),
  trash: () => req<TrashedCase[]>('/api/trash'),
  trashCase: (id: string, reason: string) => post(`/api/test-cases/${id}/trash`, { reason }),
  restoreCase: (id: string) => req<any>(`/api/trash/${id}`, { method: 'DELETE' }),
  issues: () => req<Issue[]>('/api/issues'),
  timeline: (id: string) => req<TimelineItem[]>(`/api/test-cases/${id}/timeline`),
  addNote: (id: string, text: string) => post(`/api/test-cases/${id}/notes`, { text }),
  setResult: (id: string, status: string, comment: string) => req<any>(`/api/test-cases/${id}/result`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status, comment }) }),
  setBugFiled: (id: string, filed: boolean) => req<any>(`/api/bugs/${id}/filed`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filed }) }),
  setReviewed: (id: string, reviewed: boolean) => req<any>(`/api/test-cases/${id}/reviewed`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reviewed }) }),
  resetResult: (id: string) => req<any>(`/api/test-cases/${id}/result`, { method: 'DELETE' }),
  exportSettings: () => req<ExportSettings>('/api/settings/export'),
  saveExportSettings: (b: Partial<ExportSettings>) => req<ExportSettings>('/api/settings/export', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }),
  jiraSettings: () => req<JiraSettings>('/api/settings/jira'),
  saveJiraSettings: (b: JiraSettingsInput) => req<JiraSettings>('/api/settings/jira', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }),
  testJira: () => post('/api/settings/jira/test') as Promise<{ ok: boolean; user: string; board: string | null; boardError: string | null }>,
  jiraBoards: (name: string) => req<JiraBoard[]>(`/api/jira/boards?name=${encodeURIComponent(name)}`),
  jiraIssues: () => req<JiraIssueList>('/api/jira/issues'),
  jiraBugs: () => req<JiraIssueList>('/api/jira/bugs'),
  jiraIssue: (key: string) => req<JiraIssue>(`/api/jira/issues/${encodeURIComponent(key)}`),
  setBugJira: (id: string, key: string) => req<{ ok: boolean; key: string | null }>(`/api/bugs/${id}/jira`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }) }),
  stories: () => req<Story[]>('/api/stories'),
  saveStoryTitle: (code: string, title: string) => req<any>(`/api/stories/${encodeURIComponent(code)}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title }) }),
  dailyReport: (codes: string[], from: string, to: string) => post('/api/reports/daily', { codes, from, to }) as Promise<DailyReport>,
  userStories: () => req<{ statuses: string[]; stories: UserStorySummary[]; sprints: Sprint[] }>('/api/user-stories'),
  syncSprints: (force = false) => req<{ syncedAt: string; board: string; sprints: Sprint[]; changed: string[] }>(`/api/user-stories/sprints/sync${force ? '?force=1' : ''}`, { method: 'POST' }),
  userStory: (code: string) => req<UserStory>(`/api/user-stories/${encodeURIComponent(code)}`),
  deleteUserStory: (code: string, reason: string) =>
    req<{ code: string }>(`/api/user-stories/${encodeURIComponent(code)}?reason=${encodeURIComponent(reason)}`, { method: 'DELETE' }),
  saveUserStory: (code: string, fields: Partial<UserStoryInput>, reason: string, create = false) =>
    req<{ code: string; changed: string[] }>(`/api/user-stories/${encodeURIComponent(code)}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fields, reason, create }) }),
  startTesting: () => req<{ available: boolean }>('/api/start-testing'),
  startTestingUsed: () => post('/api/start-testing'),
  testData: () => req<{ categories: string[]; items: TestDataItem[] }>('/api/test-data'),
  createTestData: (b: TestDataInput) => post('/api/test-data', b) as Promise<{ id: number }>,
  updateTestData: (id: number, b: Partial<TestDataInput>) => req<any>(`/api/test-data/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }),
  deleteTestData: (id: number) => req<any>(`/api/test-data/${id}`, { method: 'DELETE' }),
  runs: () => req<Run[]>('/api/runs'),
  run: (id: number) => req<RunDetail>(`/api/runs/${id}`),
  status: () => req<{ activeRunId: number | null }>('/api/status'),
  startRun: (opts: { ids?: string[]; module?: string; headed?: boolean }) => post('/api/runs', opts) as Promise<{ runId: number }>,
  rerunRun: (id: number) => post(`/api/runs/${id}/rerun`) as Promise<{ runId: number; count: number }>,
  cancel: () => post('/api/runs/cancel'),
  openTrace: (runId: number, caseId: string) => post(`/api/runs/${runId}/trace/${encodeURIComponent(caseId)}`),
  regression: () => req<RegressionOverview>('/api/regression'),
  startRegression: (opts: { scope?: 'suite' | 'all'; ids?: string[]; headed?: boolean }) => post('/api/regression/runs', opts) as Promise<{ runId: number }>,
  regressionReport: (runId: number) => req<RegressionReport>(`/api/regression/runs/${runId}/report`),
  regressionTimeline: (id: string) => req<RegressionTimelineItem[]>(`/api/regression/cases/${id}/timeline`),
  setRegressionResult: (id: string, status: string, comment: string) => req<any>(`/api/regression/cases/${id}/result`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status, comment }) }),
  resetRegressionResult: (id: string) => req<any>(`/api/regression/cases/${id}/result`, { method: 'DELETE' }),
  addRegressionNote: (id: string, text: string) => post(`/api/regression/cases/${id}/notes`, { text }),
  setRegressionJira: (id: string, key: string) => req<{ ok: boolean; key: string | null }>(`/api/regression/cases/${id}/jira`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }) }),
  promoteToSit: (id: string, comment: string) => post(`/api/regression/cases/${id}/promote`, { comment }) as Promise<{ ok: boolean; status: string }>,
  autoReview: (runId: number) => req<AutoReview | null>(`/api/runs/${runId}/auto-review`),
  queueReview: (runId: number, autofix: boolean) => post(`/api/runs/${runId}/auto-review`, { autofix }) as Promise<AutoReview>,
  automationSettings: () => req<AutomationSettings>('/api/settings/automation'),
  readiness: () => req<Readiness>('/api/readiness'),
  knowledge: () => req<{ docs: KnowledgeDoc[]; allowed: string[]; maxBytes: number }>('/api/knowledge'),
  uploadKnowledge: (file: File) => req<KnowledgeDoc>(`/api/knowledge?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file }),
  patchKnowledge: (id: string, description: string) => req<KnowledgeDoc>(`/api/knowledge/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ description }) }),
  removeKnowledge: (id: string) => req<{ ok: true }>(`/api/knowledge/${id}`, { method: 'DELETE' }),
  knowledgePreview: (id: string) => req<KnowledgePreview>(`/api/knowledge/${id}/preview`),
  jiraDraft: (id: string) => req<JiraDraft>(`/api/bugs/${encodeURIComponent(id)}/jira/draft`),
  createJiraBug: (id: string, d: Omit<JiraDraft, 'hasScreenshot'>) => post(`/api/bugs/${encodeURIComponent(id)}/jira/create`, d) as Promise<{ key: string; url: string; attachError: string }>,
  testWebhook: () => post('/api/settings/automation/test-webhook'),
  saveAutomationSettings: (b: Partial<AutomationSettings>) => req<AutomationSettings>('/api/settings/automation', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }),
  backup: () => req<BackupStatus>('/api/backup'),
  saveBackupSettings: (b: Partial<BackupSettings>) => req<BackupStatus>('/api/backup/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }),
  runBackup: () => post('/api/backup/run') as Promise<{ result: { file: string; size: number; warnings: string[] }; status: BackupStatus }>,
  backupUrl: (name: string) => withProject(`/api/backup/file/${encodeURIComponent(name)}`),
  importCases: () => post('/api/import') as Promise<{ imported: number }>,
  importFile: async (file: File, dryRun: boolean): Promise<ImportPreview> => {
    const res = await fetch(`/api/import/upload${dryRun ? '?dryRun=1' : ''}`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) }, body: file,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new ImportRejected(body.error ?? res.statusText, body.problems ?? [body.error ?? res.statusText]);
    return body;
  },
};

/** User Access Management case (server/uam.ts). */
export interface UamCase {
  id: string; area: string; role: string; name: string; description: string; preconditions: string; test_data: string; steps: string;
  expected: string; priority: string; requirement_ids: string; notes: string; status: string; created_at: string; updated_at: string;
}
export type UamFields = Omit<UamCase, 'id' | 'created_at' | 'updated_at'>;
export interface UamChange { field: string; old_value: string | null; new_value: string | null; reason: string; at: string }
/** A case as listed: automation (tests/uam) and its latest Access run. */
export interface UamListed extends UamCase {
  automated: boolean; run_id: number | null; run_no: number | null; run_at: string | null;
  last_status: string | null; last_error: string | null; duration_ms: number | null; screenshot: string | null;
}
export interface UamRun {
  id: number; run_no: number; started_at: string; finished_at: string | null; status: string; scope: string; headed: number; error: string | null;
  total: number; passed: number; failed: number; blocked: number; not_run: number;
}
export interface UamRunReport {
  run: Omit<UamRun, 'total' | 'passed' | 'failed' | 'blocked' | 'not_run'>;
  results: { id: string; name: string | null; area: string | null; status: string; error: string | null; duration_ms: number | null; screenshot: string | null }[];
}

export const uamApi = {
  overview: () => req<{ cases: UamListed[]; runs: UamRun[]; statuses: string[]; automated: number }>('/api/uam'),
  start: (opts: { ids?: string[]; headed?: boolean }) => post('/api/uam/runs', opts) as Promise<{ runId: number }>,
  runReport: (id: number) => req<UamRunReport>(`/api/uam/runs/${id}`),
  changes: (id: string) => req<UamChange[]>(`/api/uam/cases/${id}/changes`),
  create: (fields: Partial<UamFields>, reason: string) => post('/api/uam/cases', { fields, reason }) as Promise<{ id: string }>,
  update: (id: string, fields: Partial<UamFields>, reason: string) => req<{ changed: string[] }>(`/api/uam/cases/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fields, reason }) }),
};

/** API of one scenario suite tab (server/suite.ts). */
export const suiteApi = (key: SuiteKey) => {
  const base = `/api/${key}`;
  return {
    overview: () => req<E2eOverview>(base),
    start: (opts: { scope?: 'all'; ids?: string[]; headed?: boolean }) => post(`${base}/runs`, opts) as Promise<{ runId: number }>,
    runReport: (runId: number) => req<E2eRunReport>(`${base}/runs/${runId}`),
    scenarioRuns: (id: string) => req<E2eScenarioRun[]>(`${base}/scenarios/${id}/runs`),
    changes: (id: string) => req<E2eChange[]>(`${base}/scenarios/${id}/changes`),
    create: (fields: Partial<E2eScenarioFields>, reason: string) => post(`${base}/scenarios`, { fields, reason }) as Promise<{ id: string }>,
    update: (id: string, fields: Partial<E2eScenarioFields>, reason: string) => req<{ changed: string[] }>(`${base}/scenarios/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fields, reason }) }),
    exportUrl: (ids: string[]) => `${base}/export` + (ids.length ? `?ids=${encodeURIComponent(ids.join(','))}` : ''),
  };
};
