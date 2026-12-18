import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { db, NOT_TRASHED, LATEST_RUN, SIT_RUNS, withProject, hasProject, onOpen, currentProject, closeProjectDb } from './db';
import { listProjects, createProject, updateProject, deleteProject, projectExists, ProjectError } from './projects';
import { importTestCases, backfillWorkbookColumns, importUpload, ImportError } from './import';
import { updateCase, createCase, nextCaseId, CASE_FIELDS, CaseError } from './cases';
import { automatedIds } from './automation';
import { buildResultsWorkbook } from './export';
import { saveCaseExport, listCaseExports, caseExportFile, CaseExportError } from './case-exports';
import { exportSettings, saveExportSettings } from './export-settings';
import { listScenarioSets, getScenarioSet, saveScenarioSet, deleteScenarioSet, generateScenarioSet, scenarioPrompt, buildScenarioWorkbook, ScenarioError } from './scenarios';
import { rtmPlan, buildRtm, RtmError } from './rtm';
import { saveRtmExport, listRtmExports, rtmExportFile, RtmExportError } from './rtm-exports';
import { reportPlan, buildReport, lockReport, exportReport,reportDetail, correctReport, correctReportDate, addReportDefects, ReportError } from './test-report';
import { listReports, compareReports } from './test-report-store';
import { testDataPlan, buildTestData, TestDataExportError } from './test-data-export';
import { listGroups, createGroup, renameGroup, deleteGroup, assignGroups, groupIdsByCase, GroupError } from './groups';
import { currentBugs } from './bugs';
import { backfillHistory, backupDb, issues, timeline, recordOverride, recordNote, recordFiled, recordJiraLink } from './history';
import { storyList, saveStoryTitle, dailyUpdate } from './report';
import { listStories, getStory, saveStory, deleteStory, renameStory, StoryError, STORY_STATUSES } from './stories';
import { sprintCalendar, syncSprints } from './sprints';
import { jiraSettings, saveJiraSettings, testJira, listBoards, boardView, boardBugs, getIssue, createBug, defaultProjectKey, JiraError } from './jira';
import { startRun, rerunRun, cancelRun, activeRunId, runningRun, artifactsDir, openTrace } from './runner';
import { aiTerminalStatus, startAiTerminal } from './ai-terminal';
import { automationSettings, saveAutomationSettings } from './automation-settings';
import { backupStatus, saveBackupSettings, runBackup, backupFile, startBackupScheduler, BackupError } from './backup';import { getReview, queueReview, nextReview, startReview, finishReview, AutoReviewError } from './auto-review';
import { shellRouter } from './shell';
import { regressionOverview, regressionPick, regressionReport, regressionTimeline, setRegressionResult, resetRegressionResult, addRegressionNote, setRegressionJira, promoteToSit, RegressionError } from './regression';
import { buildE2eWorkbook } from './e2e-export';
import { defectTrackerPlan, buildDefectTracker, DefectTrackerError } from './defect-tracker-export';
import { e2e } from './e2e';
import { flakyFlips, runChanges, runProgress, readiness } from './insights';
import { listKnowledge, addKnowledge, updateKnowledge, removeKnowledge, knowledgeFile, knowledgePreview, KnowledgeError } from './knowledge';
import { startRunScheduler, nextScheduledRun, notify } from './schedule';
import { sanity } from './sanity';
import { buildSanityReport } from './sanity-report';
import { SuiteError, SUITE_FIELDS } from './suite';
import { UamError, UAM_FIELDS, getCase as getUam, createCase as createUam, updateCase as updateUam, caseChanges as uamChanges, overview as uamOverview, pick as uamPick, runReport as uamRunReport } from './uam';
import { startTestingAvailable, markStartTestingUsed } from './start-testing';
import { CATEGORIES, listTestData, createTestData, updateTestData, deleteTestData, TestDataError } from './test-data';

const app = express();
app.use(express.json({ limit: '2mb' })); // an auto-review report carries the diff of its fixes
// Every request names its project (header x-melon-project, or ?project= where a header cannot be sent: images,
// downloads, event streams). The routes then work on that project's database and folders (server/db.ts).
app.use((req, res, next) => {
  const slug = String(req.get('x-melon-project') ?? req.query.project ?? '');
  // The project list itself is not about one project (and must work while a remembered project is gone).
  if (!slug || req.path.startsWith('/api/projects')) return next();
  if (!projectExists(slug)) return res.status(404).json({ error: `Project "${slug}" not found` });
  withProject(slug, next);
});

// Projects: the side menu lists them; a new one starts empty (its own folder, .env, tests and database).
app.get('/api/projects', (_req, res) => res.json(listProjects()));
app.post('/api/projects', (req, res) => res.json(createProject(req.body ?? {})));
app.put('/api/projects/:slug', (req, res) => res.json(updateProject(String(req.params.slug), req.body ?? {})));
app.delete('/api/projects/:slug', (req, res) => {
  const slug = String(req.params.slug);
  if (runningRun()?.project === slug) throw new ProjectError(409, 'A run is in progress in this project: stop it first');
  closeProjectDb(slug);
  deleteProject(slug);
  res.json({ ok: true });
});

app.use('/artifacts', (req, res, next) => (hasProject() ? express.static(artifactsDir())(req, res, next) : res.status(400).json({ error: 'No project selected' })));

// When a project's database is opened (first request after start): a workbook in its test-cases/ folder seeds an empty
// database once (after that the dashboard owns the test cases), then the history backfill and a start-up backup.
onOpen(() => {
  if ((db.prepare('SELECT COUNT(*) c FROM test_cases').get() as { c: number }).c === 0) {
    const n = importTestCases().length;
    if (n) console.log(`Imported ${n} test cases`);
  }
  backfillWorkbookColumns();
  backfillHistory();
  backupDb('startup');
});

type Row = Record<string, any>;
const byIdNumber = 'CAST(SUBSTR(%s, 4) AS INTEGER)';

// Test cases + automation flag + the most recent result for each case.
app.get('/api/test-cases', (_req, res) => {
  const auto = automatedIds();
  const groups = groupIdsByCase();
  const flips = flakyFlips();
  const rows = db.prepare(`
    SELECT t.*, CASE WHEN o.run_id = COALESCE(r.run_id, 0) THEN o.status ELSE r.status END AS last_status, r.status AS auto_status,
           r.run_id AS last_run_id, r.duration_ms AS last_duration_ms,
           CASE WHEN o.run_id = COALESCE(r.run_id, 0) THEN o.comment ELSE r.error END AS last_error,
           o.comment AS last_comment, COALESCE(o.run_id = COALESCE(r.run_id, 0), 0) AS overridden, (rv.test_case_id IS NOT NULL) AS reviewed, u.started_at AS last_run_at, (lk.test_case_id IS NOT NULL) AS locked,
           CASE WHEN ro.run_id = rr.run_id THEN ro.status ELSE rr.status END AS reg_status, ru.reg_no AS reg_no
    FROM test_cases t
    LEFT JOIN results r ON r.test_case_id = t.id AND r.run_id = ${LATEST_RUN('t.id')}
    LEFT JOIN results rr ON rr.test_case_id = t.id AND rr.run_id = ${LATEST_RUN('t.id', 'regression')}
    LEFT JOIN runs ru ON ru.id = rr.run_id
    LEFT JOIN regression_override ro ON ro.test_case_id = t.id
    LEFT JOIN status_override o ON o.test_case_id = t.id
    LEFT JOIN case_reviewed rv ON rv.test_case_id = t.id
    LEFT JOIN runs u ON u.id = r.run_id
    LEFT JOIN locked_cases lk ON lk.test_case_id = t.id
    WHERE ${NOT_TRASHED('t.id')}
    ORDER BY ${byIdNumber.replace('%s', 't.id')}`).all() as Row[];
  res.json(rows.map((r) => ({ ...r, automated: auto.has(r.id), locked: !!r.locked, group_ids: groups.get(r.id) ?? [], flips: flips.get(r.id) ?? 0 })));
});

// Lock / unlock test cases. body: { ids: string[], locked: boolean }. Locked cases are never run, whatever way a run is started.
app.put('/api/test-cases/locked', (req, res) => {
  const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
  const locked = !!req.body?.locked;
  const known = db.prepare('SELECT 1 FROM test_cases WHERE id = ?');
  const wasLocked = db.prepare('SELECT 1 FROM locked_cases WHERE test_case_id = ?');
  for (const id of ids) {
    if (!known.get(id) || !!wasLocked.get(id) === locked) continue;
    if (locked) db.prepare('INSERT INTO locked_cases (test_case_id, locked_at) VALUES (?, ?)').run(id, new Date().toISOString());
    else db.prepare('DELETE FROM locked_cases WHERE test_case_id = ?').run(id);
    recordNote(id, locked ? 'Locked: excluded from automation runs' : 'Unlocked: included in automation runs again');
  }
  res.json({ ok: true });
});

// Edit / add test cases. The dashboard is the source of truth; every change lands in the case history (who-what-why).
const caseRoute = (fn: (req: express.Request) => unknown) => (req: express.Request, res: express.Response) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof CaseError) return res.status(e.status).json({ error: e.message });
    res.status(500).json({ error: (e as Error).message });
  }
};
app.get('/api/test-case-fields', (_req, res) => res.json({ fields: CASE_FIELDS, nextId: nextCaseId() }));
app.get('/api/test-cases/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM test_cases WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});
// body: { fields: { steps?: string, expected?: string, ... }, reason?: string }
app.put('/api/test-cases/:id', caseRoute((req) => updateCase(String(req.params.id), req.body?.fields, req.body?.reason)));
// body: { fields: {...}, reason?: string, id?: 'TC-300' } (id defaults to the next free number)
app.post('/api/test-cases', caseRoute((req) => createCase(req.body?.fields, req.body?.reason, req.body?.id)));

app.get('/api/test-cases/:id/history', (req, res) => {
  res.json(db.prepare(`
    SELECT r.*, u.started_at, u.status AS run_status FROM results r JOIN runs u ON u.id = r.run_id
    WHERE r.test_case_id = ? AND u.id IN ${SIT_RUNS} ORDER BY r.run_id DESC LIMIT 50`).all(req.params.id));
});

// Groups of test cases (e.g. "Sprint 1"): a case can be in several groups; the export can be limited to some of them.
const groupRoute = (fn: (req: express.Request) => unknown) => (req: express.Request, res: express.Response) => {
  try { res.json(fn(req)); } catch (e) { res.status(e instanceof GroupError ? e.status : 500).json({ error: (e as Error).message }); }
};
app.get('/api/groups', groupRoute(() => listGroups()));
app.post('/api/groups', groupRoute((req) => createGroup(req.body)));
app.put('/api/groups/:id', groupRoute((req) => renameGroup(Number(req.params.id), req.body)));
app.delete('/api/groups/:id', groupRoute((req) => deleteGroup(Number(req.params.id))));
// body: { ids: string[], groupIds: number[], remove?: boolean }
app.post('/api/groups/assign', groupRoute((req) => assignGroups(req.body)));

// The test cases as they are in the dashboard, with the latest result of every case, in the team's workbook layout.
// ?groups=1,2 limits it to the cases in those groups; ?name= is the file name (default: "<groups> Test Case").
const sendXlsx = (res: express.Response, { buffer, fileName }: { buffer: Buffer; fileName: string }) => {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  res.send(buffer);
};
// Every export is kept in the history (GET /api/case-exports), so it can be downloaded again as it was.
app.get('/api/export', async (req, res) => {
  try {
    const groupIds = String(req.query.groups ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
    const { buffer, fileName, groupNames, cases, counts } = await buildResultsWorkbook({ groupIds, name: String(req.query.name ?? '') });
    try { saveCaseExport(buffer, fileName, groupNames, cases, counts); } catch (e) { console.error('Could not keep the export in the history:', e); }
    sendXlsx(res, { buffer, fileName });
  } catch (e) {
    res.status(e instanceof GroupError ? e.status : 500).json({ error: (e as Error).message });
  }
});
app.get('/api/case-exports', (_req, res) => res.json(listCaseExports()));
app.get('/api/case-exports/:id/file', (req, res) => {
  try {
    sendXlsx(res, caseExportFile(Number(req.params.id)));
  } catch (e) {
    res.status(e instanceof CaseExportError ? e.status : 500).json({ error: (e as Error).message });
  }
});

// Test scenarios (Export results -> Test Scenario): generated from the user stories of the chosen groups, kept in the TS Archive.
const scenarioRoute = (fn: (req: express.Request) => unknown) => async (req: express.Request, res: express.Response) => {
  try { res.json(await fn(req)); } catch (e) {
    const status = e instanceof ScenarioError || e instanceof GroupError ? e.status : (e as any).status ? 502 : 500; // a status here = OpenAI error
    res.status(status).json({ error: (e as Error).message });
  }
};
app.get('/api/test-scenarios', scenarioRoute(() => listScenarioSets()));
// body: { groupIds: number[] } -> { system, text, stories } for the background Claude Code run
app.post('/api/test-scenarios/prompt', scenarioRoute((req) => scenarioPrompt(req.body)));
app.get('/api/test-scenarios/:id', scenarioRoute((req) => getScenarioSet(Number(req.params.id))));
// body: { groupIds: number[], name?: string, wording?: string (Claude's reply; empty = plain draft) }
app.post('/api/test-scenarios/generate', scenarioRoute((req) => generateScenarioSet(req.body)));
// body: { name?, project_name?, project_description?, doc_date?, created_by?, reviewed_by?, rows?: Scenario[] }
app.put('/api/test-scenarios/:id', scenarioRoute((req) => saveScenarioSet(Number(req.params.id), req.body)));
app.delete('/api/test-scenarios/:id', scenarioRoute((req) => deleteScenarioSet(Number(req.params.id))));
app.get('/api/test-scenarios/:id/export', async (req, res) => {
  try {
    const { buffer, fileName } = await buildScenarioWorkbook(Number(req.params.id));
    const ascii = fileName.replace(/[^ -~]/g, '_').replace(/"/g, "'");
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    res.send(buffer);
  } catch (e) {
    res.status(e instanceof ScenarioError ? e.status : 500).json({ error: (e as Error).message });
  }
});

// Requirements Traceability Matrix (Export results -> RTM): the BA's template from Project knowledge with the QA
// columns filled. plan = what will be filled + the prompt for the optional Claude Code wording run (done by the dashboard).
app.get('/api/rtm/plan', async (_req, res) => {
  try { res.json(await rtmPlan()); } catch (e) { res.status(e instanceof RtmError ? e.status : 500).json({ error: (e as Error).message }); }
});
// body: { name?: string, wording?: string (Claude's reply) }; the summary travels in the X-Rtm-Summary header.
// Every RTM is kept in the history (GET /api/rtm-exports), so it can be downloaded again as it was.
app.post('/api/rtm/export', async (req, res) => {
  try {
    const { buffer, fileName, summary, info } = await buildRtm(req.body);
    try { saveRtmExport(buffer, fileName, info); } catch (e) { console.error('Could not keep the RTM in the history:', e); }
    res.setHeader('X-Rtm-Summary', encodeURIComponent(JSON.stringify(summary)));
    sendXlsx(res, { buffer, fileName });
  } catch (e) {
    res.status(e instanceof RtmError ? e.status : 500).json({ error: (e as Error).message });
  }
});
app.get('/api/rtm-exports', (_req, res) => res.json(listRtmExports()));
app.get('/api/rtm-exports/:id/file', (req, res) => {
  try {
    sendXlsx(res, rtmExportFile(Number(req.params.id)));
  } catch (e) {
    res.status(e instanceof RtmExportError ? e.status : 500).json({ error: (e as Error).message });
  }
});

// Test Execution Report (Export results -> Test Report): the Test Report Template from Project knowledge, filled from the
// cases of the chosen groups. plan = counts, defaults and editable drafts; export = the workbook.
// The report covers the period since the last locked report (see server/test-report-store.ts).
// body: { groupIds?: number[], name?, info?: {...}, summary?: string, bottlenecks?: [{ bottleneck, impact, recommendation }] }
const reportError = (res: express.Response, e: unknown) =>
  res.status(e instanceof ReportError || e instanceof GroupError ? e.status : 500).json({ error: (e as Error).message });
app.post('/api/test-report/plan', async (req, res) => {
  try { res.json(await reportPlan(req.body ?? {})); } catch (e) { reportError(res, e); }
});
// export = the current state as a draft sheet (not saved); lock = save today's report (one per date) and close its period.
app.post('/api/test-report/export', async (req, res) => {
  try { sendXlsx(res, await buildReport(req.body ?? {})); } catch (e) { reportError(res, e); }
});
app.post('/api/test-report/lock', async (req, res) => {
  try { res.json(await lockReport(req.body ?? {})); } catch (e) { reportError(res, e); }
});
// Locked reports (History): list, one report, its sheet (one at a time), the comparison of two reports (?a=&b=) and wording corrections (body: { reason, summary?, bottlenecks? }).
app.get('/api/test-reports', (_req, res) => res.json(listReports()));
app.get('/api/test-reports/compare', (req, res) => {
  const out = compareReports(Number(req.query.a), Number(req.query.b));
  if (!out) return res.status(404).json({ error: 'Report not found.' });
  res.json(out);
});
app.get('/api/test-reports/:id', (req, res) => {
  try { res.json(reportDetail(Number(req.params.id))); } catch (e) { reportError(res, e); }
});
app.get('/api/test-reports/:id/export', async (req, res) => {
  try { sendXlsx(res, await exportReport(Number(req.params.id))); } catch (e) { reportError(res, e); }
});
app.post('/api/test-reports/:id/date', (req, res) => {
  try { res.json(correctReportDate(Number(req.params.id), req.body ?? {})); } catch (e) { reportError(res, e); }
});
app.post('/api/test-reports/:id/defects', async (req, res) => {
  try { res.json(await addReportDefects(Number(req.params.id), req.body ?? {})); } catch (e) { reportError(res, e); }
});
app.post('/api/test-reports/:id/corrections', (req, res) => {
  try { res.json(correctReport(Number(req.params.id), req.body ?? {})); } catch (e) { reportError(res, e); }
});

// Test Data Document (Export results -> Test Data): the Test Data Document from Project knowledge filled from the Test data tab
// (no passwords). body: { categories?: string[], name?, info?: { projectName, projectDescription, preparedBy, reviewedBy }, rows?: [{ id, description, responsibility, period, reset, archive }] }
const testDataExportError = (res: express.Response, e: unknown) =>
  res.status(e instanceof TestDataExportError ? e.status : 500).json({ error: (e as Error).message });
app.post('/api/test-data-export/plan', (req, res) => {
  try { res.json(testDataPlan(req.body ?? {})); } catch (e) { testDataExportError(res, e); }
});
app.post('/api/test-data-export/export', async (req, res) => {
  try {
    const { buffer, fileName } = await buildTestData(req.body ?? {});
    const ascii = fileName.replace(/[^ -~]/g, '_').replace(/"/g, "'");
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    res.send(buffer);
  } catch (e) { testDataExportError(res, e); }
});

// Defect Tracker (Export results -> Defect Tracker): the Defect Tracker Template from Project knowledge filled with the Jira
// board's Bug tickets (cancelled ones left out). body: { sprints?: string[], name?, statusMap?, severityMap?, priorityMap?, browser?, os? }
const defectTrackerError = (res: express.Response, e: unknown) =>
  res.status(e instanceof DefectTrackerError || e instanceof JiraError ? e.status : 500).json({ error: (e as Error).message });
app.get('/api/defect-tracker/plan', async (_req, res) => {
  try { res.json(await defectTrackerPlan()); } catch (e) { defectTrackerError(res, e); }
});
app.post('/api/defect-tracker/export', async (req, res) => {
  try {
    const { buffer, fileName } = await buildDefectTracker(req.body ?? {});
    const ascii = fileName.replace(/[^ -~]/g, '_').replace(/"/g, "'");
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    res.send(buffer);
  } catch (e) { defectTrackerError(res, e); }
});

// Trash: deleted test cases with the reason. Nothing is erased, so a case can be restored with its ID and history.
app.get('/api/trash', (_req, res) => {
  res.json(db.prepare(`
    SELECT t.id, t.module, t.feature, t.name, t.priority, x.reason, x.deleted_at
    FROM trashed_cases x JOIN test_cases t ON t.id = x.test_case_id
    ORDER BY x.deleted_at DESC`).all());
});
app.post('/api/test-cases/:id/trash', (req, res) => {
  const reason = String(req.body?.reason ?? '').trim();
  if (!reason) return res.status(400).json({ error: 'A reason is required' });
  if (!db.prepare('SELECT 1 FROM test_cases WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Not found' });
  db.prepare('INSERT OR REPLACE INTO trashed_cases (test_case_id, reason, deleted_at) VALUES (?, ?, ?)').run(req.params.id, reason, new Date().toISOString());
  recordNote(req.params.id, `Moved to trash: ${reason}`);
  res.json({ ok: true });
});
app.delete('/api/trash/:id', (req, res) => {
  if (!db.prepare('DELETE FROM trashed_cases WHERE test_case_id = ?').run(req.params.id).changes) return res.status(404).json({ error: 'Not in the trash' });
  recordNote(req.params.id, 'Restored from trash');
  res.json({ ok: true });
});

// Test data (accounts, environments, input formats...), passwords included: also the automation's settings (BASE_URL...).
const dataRoute = (fn: (req: express.Request) => unknown) => (req: express.Request, res: express.Response) => {
  try { res.json(fn(req)); } catch (e) {
    res.status(e instanceof TestDataError ? e.status : 500).json({ error: (e as Error).message });
  }
};
app.get('/api/test-data', dataRoute(() => ({ categories: CATEGORIES, items: listTestData() })));
app.post('/api/test-data', dataRoute((req) => createTestData(req.body)));
app.put('/api/test-data/:id', dataRoute((req) => updateTestData(Number(req.params.id), req.body)));
app.delete('/api/test-data/:id', dataRoute((req) => deleteTestData(Number(req.params.id))));

// The one-time Start testing form: is it still offered for this project, and "it was used".
app.get('/api/start-testing', (_req, res) => res.json({ available: startTestingAvailable() }));
app.post('/api/start-testing', (_req, res) => { markStartTestingUsed(); res.json({ ok: true }); });

app.get('/api/bugs', (_req, res) => res.json(currentBugs()));

// Permanent history: every bug / blocker ever raised (resolved ones included) and the full timeline of a test case.
app.get('/api/issues', (_req, res) => res.json(issues()));
app.get('/api/test-cases/:id/timeline', (req, res) => res.json(timeline(req.params.id)));
app.post('/api/test-cases/:id/notes', (req, res) => {
  const text = String(req.body?.text ?? '').trim();
  if (!text) return res.status(400).json({ error: 'Note is empty' });
  recordNote(req.params.id, text);
  res.json({ ok: true });
});

// Correct the verdict of a test case's latest run and/or leave a comment. status: Passed | Failed | Blocked.
const markReviewed = (id: string, reviewed = true) => {
  if (reviewed) db.prepare(`INSERT OR REPLACE INTO case_reviewed (test_case_id, run_id, reviewed_at) VALUES (?, 0, ?)`).run(id, new Date().toISOString());
  else db.prepare('DELETE FROM case_reviewed WHERE test_case_id = ?').run(id);
};

// Tick / untick the "checked" guide mark of a test case (Blocked tab). Plain on/off, independent of runs and status.
app.put('/api/test-cases/:id/reviewed', (req, res) => {
  markReviewed(req.params.id, !!req.body?.reviewed);
  res.json({ ok: true });
});

app.put('/api/test-cases/:id/result', (req, res) => {
  const { status, comment } = req.body ?? {};
  // 'Not Run' = reset to Not executed (e.g. the case was rewritten, so its last verdict no longer applies); the next run replaces it.
  if (!['Passed', 'Failed', 'Blocked', 'Not Run'].includes(status)) return res.status(400).json({ error: 'Status must be Passed, Failed, Blocked or Not Run' });
  if (status === 'Not Run' && !String(comment ?? '').trim()) return res.status(400).json({ error: 'A comment is required when resetting a case to Not executed' });
  const last = db.prepare(`SELECT ${LATEST_RUN('?')} AS run_id`).get(req.params.id) as { run_id: number | null };
  // A case that has never been executed has no result row: the tester's status is kept under run 0 (comment optional)
  // and is replaced by the first real run.
  if (!last.run_id) last.run_id = 0;
  db.prepare(`INSERT INTO status_override (test_case_id, run_id, status, comment, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(test_case_id) DO UPDATE SET run_id=excluded.run_id, status=excluded.status, comment=excluded.comment, updated_at=excluded.updated_at`)
    .run(req.params.id, last.run_id, status, String(comment ?? '').trim(), new Date().toISOString());
  const auto = db.prepare('SELECT status FROM results WHERE run_id=? AND test_case_id=?').get(last.run_id, req.params.id) as Row | undefined;
  recordOverride(req.params.id, last.run_id, auto?.status ?? 'Not Run', status, String(comment ?? '').trim());
  markReviewed(req.params.id); // changing anything counts as checked
  res.json({ ok: true });
});

// Mark a bug as already written up as a ticket (or not).
app.put('/api/bugs/:id/filed', (req, res) => {
  if (req.body?.filed) db.prepare('INSERT OR REPLACE INTO bug_filed (test_case_id, filed_at) VALUES (?, ?)').run(req.params.id, new Date().toISOString());
  else db.prepare('DELETE FROM bug_filed WHERE test_case_id = ?').run(req.params.id);
  recordFiled(req.params.id, !!req.body?.filed);
  res.json({ ok: true });
});

// Link a bug to its Jira ticket. key: an issue key or any issue link (".../browse/PROJ-12", "...?selectedIssue=PROJ-12");
// empty removes the link. Linking also marks the bug as filed.
app.put('/api/bugs/:id/jira', (req, res) => {
  const id = req.params.id;
  const raw = String(req.body?.key ?? '').trim();
  const key = (/(?:\/browse\/|selectedIssue=)([A-Z][A-Z0-9_]*-\d+)/i.exec(raw)?.[1] ?? raw).toUpperCase();
  if (key && !/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) return res.status(400).json({ error: 'Enter a Jira issue key like PROJ-123, or paste the issue link' });
  res.json({ ok: true, key: linkJira(id, key) });
});
/** Links a bug (test case) to a Jira key ('' unlinks); linking also marks it as filed. Returns the key now linked. */
function linkJira(id: string, key: string): string | null {
  const previous = (db.prepare('SELECT issue_key FROM bug_jira WHERE test_case_id = ?').get(id) as Row | undefined)?.issue_key ?? null;
  if (key === (previous ?? '')) return previous;
  const at = new Date().toISOString();
  if (key) {
    db.prepare('INSERT OR REPLACE INTO bug_jira (test_case_id, issue_key, linked_at) VALUES (?, ?, ?)').run(id, key, at);
    if (!db.prepare('SELECT 1 FROM bug_filed WHERE test_case_id = ?').get(id)) {
      db.prepare('INSERT INTO bug_filed (test_case_id, filed_at) VALUES (?, ?)').run(id, at);
      recordFiled(id, true);
    }
  } else db.prepare('DELETE FROM bug_jira WHERE test_case_id = ?').run(id);
  recordJiraLink(id, key || null, previous);
  return key || null;
}

// "Create in Jira": the draft the tester checks first, then the Bug ticket itself (screenshot attached, linked back here).
const bugOf = (id: string) => currentBugs().find((b) => b.id === id && b.status === 'Failed');
app.get('/api/bugs/:id/jira/draft', (req, res) => {
  const bug = bugOf(req.params.id);
  if (!bug) return res.status(404).json({ error: 'No open bug for this test case' });
  const priority = (db.prepare('SELECT priority FROM test_cases WHERE id = ?').get(bug.id) as Row | undefined)?.priority ?? '';
  const verdict = (getReview(bug.runId)?.cases as Row[] | undefined)?.find((c) => c.id === bug.id);
  const review = verdict ? `\n\nQA review (Melon Chat): ${verdict.verdict}${verdict.reason ? ` — ${verdict.reason}` : ''}` : '';
  res.json({ projectKey: defaultProjectKey(), summary: bug.title, description: `${bug.body}${review}\n\nFound by Melon QA in run #${bug.runId} (${bug.id}).`, priority, hasScreenshot: !!bug.screenshot });
});
app.post('/api/bugs/:id/jira/create', jiraRoute(async (req) => {
  const bug = bugOf(String(req.params.id));
  if (!bug) throw new JiraError(404, 'No open bug for this test case');
  if ((db.prepare('SELECT issue_key FROM bug_jira WHERE test_case_id = ?').get(bug.id) as Row | undefined)?.issue_key) throw new JiraError(409, 'This bug is already linked to a Jira ticket');
  const file = bug.screenshot ? path.join(artifactsDir(), bug.screenshot) : '';
  const screenshot = file && fs.existsSync(file) ? { name: `${bug.id}-run${bug.runId}.png`, data: fs.readFileSync(file) } : null;
  const made = await createBug({ ...req.body, screenshot });
  linkJira(bug.id, made.key);
  return made;
}));

// Jira connection (read-only, stored in .env). The token is never sent back to the browser.
function jiraRoute(fn: (req: express.Request) => unknown) {
  return async (req: express.Request, res: express.Response) => {
    try { res.json(await fn(req)); } catch (e) { res.status(e instanceof JiraError ? e.status : 500).json({ error: (e as Error).message }); }
  };
}
app.get('/api/settings/jira', jiraRoute(() => jiraSettings()));
app.put('/api/settings/jira', jiraRoute((req) => saveJiraSettings(req.body ?? {})));
app.post('/api/settings/jira/test', jiraRoute(() => testJira()));
app.get('/api/jira/boards', jiraRoute((req) => listBoards(String(req.query.name ?? ''))));
app.get('/api/jira/issues', jiraRoute(() => boardView()));
app.get('/api/jira/bugs', jiraRoute(() => boardBugs()));
app.get('/api/jira/issues/:key', jiraRoute((req) => getIssue(String(req.params.key))));
// How the exported workbook shows the executions (Executed By name, automation footprint in Notes/Comments).
app.get('/api/settings/export', (_req, res) => res.json(exportSettings()));
app.put('/api/settings/export', (req, res) => res.json(saveExportSettings(req.body ?? {})));

// User stories (the workbook's Requirements column) and the daily update for a selection of them.
app.get('/api/stories', (_req, res) => res.json(storyList()));
app.put('/api/stories/:code', (req, res) => {
  saveStoryTitle(req.params.code, String(req.body?.title ?? ''));
  res.json({ ok: true });
});
// User stories page: the tester's own write-up of each story (story, acceptance criteria, scope), linked to the cases.
const storyRoute = (fn: (req: express.Request) => unknown) => (req: express.Request, res: express.Response) => {
  try { res.json(fn(req)); } catch (e) { res.status(e instanceof StoryError ? e.status : 500).json({ error: (e as Error).message }); }
};
app.get('/api/user-stories', storyRoute(() => ({ statuses: STORY_STATUSES, stories: listStories(), sprints: sprintCalendar() })));
// Refresh the sprint calendar from the Jira board and follow the board's new sprints per story (?force=1 skips the 15 min wait).
app.post('/api/user-stories/sprints/sync', async (req, res) => {
  try { res.json(await syncSprints(req.query.force === '1')); }
  catch (e) { res.status(e instanceof StoryError || e instanceof JiraError ? e.status : 500).json({ error: (e as Error).message }); }
});
app.get('/api/user-stories/:code', storyRoute((req) => getStory(String(req.params.code))));
// body: { fields: { title?, story?, criteria?: [{ n?, text }], in_scope?, out_scope?, notes?, source?, status?, sprints?: [{ sprint, carried? }] }, reason?, create?: boolean }
app.put('/api/user-stories/:code', storyRoute((req) => saveStory(String(req.params.code), req.body, !!req.body?.create)));
// body: { to, reason? }. Moves a story to its Jira key; the old code stays as an alias, so cases that use it keep their link.
app.post('/api/user-stories/:code/rename', storyRoute((req) => renameStory(String(req.params.code), String(req.body?.to ?? ''), String(req.body?.reason ?? ''))));
// body: { reason? }. Removes the written story only; the full text stays in the permanent story history.
app.delete('/api/user-stories/:code', storyRoute((req) => deleteStory(String(req.params.code), String(req.body?.reason ?? req.query.reason ?? ''))));
app.post('/api/reports/daily', async (req, res) => {
  try {
    const { codes, from, to } = req.body ?? {};
    res.json(await dailyUpdate(Array.isArray(codes) ? codes.map(String) : [], from, to));
  } catch (e) {
    res.status((e as any).status === 400 ? 400 : 500).json({ error: (e as Error).message });
  }
});

// Back to what the automation reported.
app.delete('/api/test-cases/:id/result', (req, res) => {
  const o = db.prepare("SELECT o.run_id, COALESCE(r.status, 'Not Run') AS status FROM status_override o LEFT JOIN results r ON r.run_id=o.run_id AND r.test_case_id=o.test_case_id WHERE o.test_case_id = ?").get(req.params.id) as Row | undefined;
  db.prepare('DELETE FROM status_override WHERE test_case_id = ?').run(req.params.id);
  if (o) { recordOverride(req.params.id, o.run_id, o.status, null, ''); markReviewed(req.params.id); }
  res.json({ ok: true });
});

// Melon Chat (separate process): read-only status for the Settings page, and a loopback-only "start it" button.
app.get('/api/ai-terminal/status', async (_req, res) => res.json(await aiTerminalStatus()));
app.post('/api/ai-terminal/start', async (req, res) => {
  const ip = req.socket.remoteAddress ?? '';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)) return res.status(403).json({ error: 'Only allowed from this machine' });
  try { res.json(await startAiTerminal()); } catch (e) { res.status(500).json({ error: (e as Error).message }); }
});

// Shell tab: PowerShell in the project folder (git pull / push by hand). Loopback-only, see shell.ts.
app.use('/api/shell', shellRouter);

// Add-only: cases from test-cases/*.xlsx whose ID is not in the dashboard yet. Existing cases are never overwritten.
app.post('/api/import', (_req, res) => {
  const added = importTestCases();
  for (const id of added) recordNote(id, 'Added from the workbook in test-cases/');
  res.json({ imported: added.length, ids: added });
});

// Upload a workbook in the team's layout (raw .xlsx body, file name in X-File-Name). Add-only and all or nothing:
// an invalid row cancels the whole file. ?dryRun=1 only previews what would be added / skipped.
app.post('/api/import/upload', express.raw({ type: () => true, limit: '25mb' }), (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'No file received', problems: ['No file received.'] });
  const fileName = decodeURIComponent(String(req.get('x-file-name') ?? 'upload.xlsx'));
  try {
    res.json(importUpload(req.body, fileName, req.query.dryRun === '1'));
  } catch (e) {
    if (e instanceof ImportError) return res.status(400).json({ error: e.message, problems: e.problems });
    res.status(500).json({ error: (e as Error).message, problems: [(e as Error).message] });
  }
});

app.get('/api/runs', (_req, res) => {
  res.json(db.prepare(`
    SELECT u.id, u.started_at, u.finished_at, u.status, u.scope, u.headed, u.error,
      (SELECT COUNT(*) FROM results WHERE run_id=u.id) AS total,
      (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status='Passed') AS passed,
      (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status='Failed') AS failed,
      (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status IN ('Blocked','Skipped')) AS blocked,
      (SELECT COUNT(*) FROM results WHERE run_id=u.id AND status='Not Run') AS not_run,
      (SELECT status FROM auto_reviews WHERE run_id=u.id) AS review_status
    FROM runs u WHERE u.track = 'sit' ORDER BY u.id DESC LIMIT 100`).all());
});

app.get('/api/runs/:id', (req, res) => {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(req.params.id) as Row | undefined;
  if (!run) return res.status(404).json({ error: 'Not found' });
  const results = db.prepare(`
    SELECT r.*, t.name, t.module FROM results r LEFT JOIN test_cases t ON t.id = r.test_case_id
    WHERE r.run_id = ? ORDER BY ${byIdNumber.replace('%s', 'r.test_case_id')}`).all(req.params.id);
  const id = Number(req.params.id);
  res.json({ ...run, log: String(run.log).slice(-20000), results, progress: run.status === 'running' ? runProgress(id) : null, changes: run.status === 'running' ? null : runChanges(id) });
});

// activeRunId = this project's run; running = the run of any project (one at a time), for the Melon Chat's checks.
app.get('/api/status', (_req, res) => res.json({ activeRunId: hasProject() ? activeRunId() : null, running: runningRun() }));

// body: { ids?: string[], module?: string, headed?: boolean }; no ids/module = every automated case
function sitPick({ ids, module }: { ids?: unknown; module?: unknown } = {}) {
  const auto = automatedIds();
  let pick = (db.prepare(`SELECT id, module FROM test_cases WHERE ${NOT_TRASHED('id')} AND id NOT IN (SELECT test_case_id FROM locked_cases)`).all() as Row[]).filter((t) => auto.has(t.id));
  let scope = 'All automated';
  if (Array.isArray(ids) && ids.length) {
    pick = pick.filter((t) => ids.includes(t.id));
    scope = ids.length === 1 ? ids[0] : `${ids.length} selected`;
  } else if (module) {
    pick = pick.filter((t) => t.module === module);
    scope = `Module: ${module}`;
  }
  return { ids: pick.map((t) => t.id as string), scope };
}
app.post('/api/runs', (req, res) => {
  try {
    const { ids, scope } = sitPick(req.body ?? {});
    res.status(201).json({ runId: startRun(ids, scope, !!req.body?.headed) });
  } catch (e) {
    res.status(409).json({ error: (e as Error).message });
  }
});

// Reruns the failed / blocked cases of a finished run inside that same run (no new run, no extra history count).
app.post('/api/runs/:id/rerun', (req, res) => {
  try {
    res.status(202).json({ runId: Number(req.params.id), ...rerunRun(Number(req.params.id)) });
  } catch (e) {
    res.status(409).json({ error: (e as Error).message });
  }
});

// Opens the Playwright trace viewer for one result (on this machine; traces of the last 20 runs are kept).
app.post('/api/runs/:id/trace/:caseId', (req, res) => {
  if (!openTrace(Number(req.params.id), String(req.params.caseId))) return res.status(404).json({ error: 'No trace for this result (only failures keep one, for the last 20 runs)' });
  res.json({ ok: true });
});
app.post('/api/runs/cancel', (_req, res) => res.json({ cancelled: cancelRun() }));

// Regression track (server/regression.ts): own runs (Regression #n), statuses, issues and per-run execution report.
// Rerun, cancel, run detail and auto-review use the /api/runs routes above (they work per run id).
const regressionRoute = (fn: (req: express.Request) => unknown) => (req: express.Request, res: express.Response) => {
  try { res.json(fn(req)); } catch (e) { res.status(e instanceof RegressionError ? e.status : 500).json({ error: (e as Error).message }); }
};
app.get('/api/regression', regressionRoute(() => regressionOverview()));
// body: { scope?: 'suite' | 'all', ids?: string[], headed?: boolean }; default = the Regression group
app.post('/api/regression/runs', (req, res) => {
  try {
    const { ids, scope } = regressionPick(req.body ?? {});
    res.status(201).json({ runId: startRun(ids, scope, !!req.body?.headed, 'regression') });
  } catch (e) {
    res.status(e instanceof RegressionError ? e.status : 409).json({ error: (e as Error).message });
  }
});
app.get('/api/regression/runs/:id/report', regressionRoute((req) => regressionReport(Number(req.params.id))));
app.get('/api/regression/cases/:id/timeline', regressionRoute((req) => regressionTimeline(String(req.params.id))));
app.put('/api/regression/cases/:id/result', regressionRoute((req) => setRegressionResult(String(req.params.id), req.body?.status, req.body?.comment)));
app.delete('/api/regression/cases/:id/result', regressionRoute((req) => resetRegressionResult(String(req.params.id))));
app.post('/api/regression/cases/:id/notes', regressionRoute((req) => addRegressionNote(String(req.params.id), req.body?.text)));
app.put('/api/regression/cases/:id/jira', regressionRoute((req) => setRegressionJira(String(req.params.id), req.body?.key)));
app.post('/api/regression/cases/:id/promote', regressionRoute((req) => promoteToSit(String(req.params.id), req.body?.comment)));

// Scenario suites (server/suite.ts): E2E (/api/e2e, E2E-001..., server/e2e.ts) and Sanity (/api/sanity, SAN-001...,
// server/sanity.ts), each with its own tab, runs (E2E run #n / Sanity run #n) and stage results.
const suiteRoute = (fn: (req: express.Request) => unknown) => (req: express.Request, res: express.Response) => {
  try { res.json(fn(req)); } catch (e) { res.status(e instanceof SuiteError ? e.status : 500).json({ error: (e as Error).message }); }
};
// The Sanity Test Report (Test Report template filled from the Sanity runs of ?date=YYYY-MM-DD, default today; ?name= is the file name).
app.get('/api/sanity/test-report', async (req, res) => {
  try {
    const { buffer, fileName } = await buildSanityReport({ date: String(req.query.date ?? ''), name: String(req.query.name ?? '') });
    sendXlsx(res, { buffer, fileName });
  } catch (e) {
    res.status(404).json({ error: (e as Error).message });
  }
});
for (const [base, suite] of [['/api/e2e', e2e], ['/api/sanity', sanity]] as const) {
  const { key } = suite.cfg;
  app.get(base, suiteRoute(() => suite.overview()));
  app.get(`${base}/fields`, suiteRoute(() => SUITE_FIELDS));
  // The test case document (.xlsx, Test Case layout) with the latest run of each scenario. ?ids=E2E-001,E2E-004 limits it; ?name= is the file name.
  app.get(`${base}/export`, async (req, res) => {
    try {
      const ids = String(req.query.ids ?? '').split(',').filter((x) => x.trim());
      sendXlsx(res, await buildE2eWorkbook({ ids, name: String(req.query.name ?? '') }, suite));
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });
  // body: { ids?: string[], scope?: 'all', headed?: boolean }; default = the scenarios included in "Run all"
  app.post(`${base}/runs`, (req, res) => {
    try {
      const { ids, scope } = suite.pick(req.body ?? {});
      res.status(201).json({ runId: startRun(ids, scope, !!req.body?.headed, key) });
    } catch (e) {
      res.status(e instanceof SuiteError ? e.status : 409).json({ error: (e as Error).message });
    }
  });
  // A run made outside the dashboard (command line), recorded as a finished run; body: see importRun in server/suite.ts.
  app.post(`${base}/import`, suiteRoute((req) => suite.importRun(req.body)));
  app.get(`${base}/runs/:id`, suiteRoute((req) => suite.runReport(Number(req.params.id))));
  app.get(`${base}/scenarios/:id`, suiteRoute((req) => suite.getScenario(String(req.params.id).toUpperCase())));
  app.get(`${base}/scenarios/:id/runs`, suiteRoute((req) => suite.scenarioRuns(String(req.params.id).toUpperCase())));
  app.get(`${base}/scenarios/:id/changes`, suiteRoute((req) => suite.scenarioChanges(String(req.params.id).toUpperCase())));
  // body: { fields: {...}, reason?: string, id?: 'E2E-001' }
  app.post(`${base}/scenarios`, (req, res) => {
    try { res.status(201).json(suite.createScenario(req.body?.fields, req.body?.reason, req.body?.id)); } catch (e) { res.status(e instanceof SuiteError ? e.status : 500).json({ error: (e as Error).message }); }
  });
  app.put(`${base}/scenarios/:id`, suiteRoute((req) => suite.updateScenario(String(req.params.id).toUpperCase(), req.body?.fields, req.body?.reason)));
  // body: { map: { "E2E-008": "E2E-007", ... }, reason: string }
  app.post(`${base}/renumber`, suiteRoute((req) => suite.renumberScenarios(req.body?.map, req.body?.reason)));
}

// User Access Management cases (server/uam.ts): UAM-001..., own tab (🔐 Access), automation in tests/uam, own runs
// (Access run #n). Rerun, cancel and the run log use the /api/runs routes above (they work per run id).
const uamRoute = (fn: (req: express.Request) => unknown, status = 200) => (req: express.Request, res: express.Response) => {
  try { res.status(status).json(fn(req)); } catch (e) { res.status(e instanceof UamError ? e.status : 500).json({ error: (e as Error).message }); }
};
app.get('/api/uam', uamRoute(() => uamOverview()));
// body: { ids?: string[], headed?: boolean }; no ids = every automated case
app.post('/api/uam/runs', (req, res) => {
  try {
    const { ids, scope } = uamPick(req.body ?? {});
    res.status(201).json({ runId: startRun(ids, scope, !!req.body?.headed, 'uam') });
  } catch (e) {
    res.status(e instanceof UamError ? e.status : 409).json({ error: (e as Error).message });
  }
});
app.get('/api/uam/runs/:id', uamRoute((req) => uamRunReport(Number(req.params.id))));
app.get('/api/uam/fields', uamRoute(() => UAM_FIELDS));
app.get('/api/uam/cases/:id', uamRoute((req) => getUam(String(req.params.id).toUpperCase())));
app.get('/api/uam/cases/:id/changes', uamRoute((req) => uamChanges(String(req.params.id).toUpperCase())));
// body: { fields: {...}, reason?: string, id?: 'UAM-001' }
app.post('/api/uam/cases', uamRoute((req) => createUam(req.body?.fields, req.body?.reason, req.body?.id), 201));
app.put('/api/uam/cases/:id', uamRoute((req) => updateUam(String(req.params.id).toUpperCase(), req.body?.fields, req.body?.reason)));

// Settings → Automation: sign-in retry, auto-review and auto-fix of failed runs.
app.get('/api/settings/automation', (_req, res) => res.json({ ...automationSettings(), nextScheduledRun: nextScheduledRun() }));
app.post('/api/settings/automation/test-webhook', async (_req, res) => {
  try {
    if (!(await notify(`👋 Melon QA: test message from project "${listProjects().find((p) => p.slug === currentProject())?.name}". Run results will arrive here.`))) return res.status(400).json({ error: 'Save a webhook URL first' });
    res.json({ ok: true });
  } catch (e) { res.status(502).json({ error: (e as Error).message }); }
});
app.put('/api/settings/automation', (req, res) => {
  try { res.json(saveAutomationSettings(req.body ?? {})); } catch (e) { res.status(400).json({ error: (e as Error).message }); }
});
// Project → Knowledge: the project's reference documents (BRD, specs, the export templates), the same files the Melon Chat
// lists for Claude. Upload: raw file body, ?name= and ?description=. raw: ?project= works for <iframe>/<img>; ?download=1 saves it.
function knowledgeRoute(fn: (req: express.Request) => unknown) {
  return async (req: express.Request, res: express.Response) => {
    try { res.json(await fn(req)); } catch (e) { res.status(e instanceof KnowledgeError ? e.status : 500).json({ error: (e as Error).message }); }
  };
}
app.get('/api/knowledge', knowledgeRoute(() => listKnowledge()));
app.post('/api/knowledge', express.raw({ type: () => true, limit: '51mb' }), knowledgeRoute((req) =>
  addKnowledge(String(req.query.name ?? ''), Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), String(req.query.description ?? ''))));
app.patch('/api/knowledge/:id', knowledgeRoute((req) => updateKnowledge(String(req.params.id), req.body?.description)));
app.delete('/api/knowledge/:id', knowledgeRoute((req) => removeKnowledge(String(req.params.id))));
app.get('/api/knowledge/:id/preview', knowledgeRoute((req) => knowledgePreview(String(req.params.id))));
app.get('/api/knowledge/:id/raw', (req, res) => {
  try {
    const f = knowledgeFile(String(req.params.id));
    res.setHeader('Content-Type', f.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    res.sendFile(f.file);
  } catch (e) { res.status(e instanceof KnowledgeError ? e.status : 500).json({ error: (e as Error).message }); }
});
// QA Updates → release readiness: Go / No-go from the latest results and the thresholds above.
app.get('/api/readiness', (_req, res) => res.json(readiness()));

// Settings → Backup: status + list, settings, "Back up now", download of a kept backup. See server/backup.ts.
const backupRoute = (fn: (req: express.Request) => unknown) => async (req: express.Request, res: express.Response) => {
  try { res.json(await fn(req)); } catch (e) { res.status(e instanceof BackupError ? e.status : 500).json({ error: (e as Error).message }); }
};
app.get('/api/backup', backupRoute(() => backupStatus()));
app.put('/api/backup/settings', backupRoute((req) => { saveBackupSettings(req.body ?? {}); return backupStatus(); }));
app.post('/api/backup/run', backupRoute(async () => ({ result: await runBackup('manual'), status: await backupStatus() })));
app.get('/api/backup/file/:name', (req, res) => {
  try { res.download(backupFile(String(req.params.name))); } catch (e) { res.status(e instanceof BackupError ? e.status : 500).json({ error: (e as Error).message }); }
});
startBackupScheduler();
startRunScheduler({
  sit: () => sitPick(),
  regression: () => regressionPick({}),
  e2e: () => e2e.pick({}),
  sanity: () => sanity.pick({}),
  uam: () => uamPick({}),
});

// Auto-review of a run: the report (or null), "Review now" (body: { autofix?: boolean }), and the Melon Chat's side of it
// (next = the run to review or null, start, finish = the report). See server/auto-review.ts.
const reviewRoute = (fn: (req: express.Request) => unknown) => (req: express.Request, res: express.Response) => {
  try { res.json(fn(req)); } catch (e) { res.status(e instanceof AutoReviewError ? e.status : 500).json({ error: (e as Error).message }); }
};
app.get('/api/runs/:id/auto-review', reviewRoute((req) => getReview(Number(req.params.id))));
app.post('/api/runs/:id/auto-review', reviewRoute((req) => queueReview(Number(req.params.id), req.body?.autofix !== undefined ? !!req.body.autofix : automationSettings().autoFix)));
app.get('/api/auto-review/next', reviewRoute(() => nextReview()));
app.post('/api/auto-review/:id/start', reviewRoute((req) => startReview(Number(req.params.id), String(req.body?.convId ?? ''), !!req.body?.autofix)));
app.post('/api/auto-review/:id/finish', reviewRoute((req) => finishReview(Number(req.params.id), req.body ?? {})));

// Serve the built dashboard when available (npm run dashboard:build).
const DIST = path.resolve(__dirname, '..', 'dashboard', 'dist');
if (fs.existsSync(DIST)) {
  app.use(express.static(DIST));
  app.get(/^\/(?!api|artifacts).*/, (_req, res) => res.sendFile(path.join(DIST, 'index.html')));
}

// Errors a route did not catch itself, e.g. a request without a project: JSON, with the status the error carries.
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(err instanceof ProjectError ? err.status : 500).json({ error: err.message });
});

const PORT = Number(process.env.DASHBOARD_PORT ?? 3001);
app.listen(PORT, '127.0.0.1', () => // no auth: never reachable from the network
  console.log(`Dashboard API on http://localhost:${PORT}`));
