# Melon QA — Technical Documentation

| Field | Value |
|---|---|
| Document | Melon QA technical documentation |
| Document version | 1.1 |
| System version | 1.0.0 (`package.json`) |
| Last updated | 2026-12-18 |
| Audience | Developers, QA engineers, whoever installs or maintains Melon QA |
| User guide | [manual/USER-MANUAL.md](manual/USER-MANUAL.md) (step-by-step, with screenshots) |

### Document history

| Version | Date | Author | Changes |
|---|---|---|---|
| 1.0 | 2026-12-18 | Melon QA team | First full version: architecture, setup, data, API, automation, Melon Chat, security, troubleshooting |
| 1.1 | 2026-12-18 | Melon QA team | Version control: the `projects/` folder is no longer tracked in git |

> Change this table every time the document changes: add a row, raise the version (1.0 → 1.1 for small edits, 2.0 for a rewrite), and commit the document together with the code change it describes.

---

## 1. What Melon QA is

Melon QA is a **local QA platform** that runs on one computer. It keeps several applications under test ("projects") apart, and for each one it offers:

- a **dashboard** for test cases, runs, bugs, blocked cases, user stories, test data and reports;
- **Playwright + TypeScript automation** per project (SIT test cases, Regression, E2E journeys, Sanity checks, Access/UAM checks);
- **Melon Chat**, a chat interface to the official **Claude Code** CLI (or the **OpenAI Codex** CLI) that works inside this repository: it can read the data, write tests, fix the automation and change the dashboard itself;
- **exports** to Excel/Word templates: test case sheet, test scenarios, RTM, daily test report, test data document, defect tracker;
- **integrations**: Jira (board, sprints, bug creation), Google Drive backup, Teams/Slack webhook for scheduled runs.

Nothing listens beyond `127.0.0.1`. There are no user accounts: whoever uses the computer uses the platform.

## 2. Architecture

```
 Browser (http://localhost:3001  or :5173 in dev)
   │  React + Vite dashboard (dashboard/src)
   │
   ├── REST /api/*  ─────────────►  QA API  (server/index.ts, Express, 127.0.0.1:3001)
   │     header x-melon-project         │  node:sqlite → projects/<slug>/data/dashboard.db
   │                                    │  spawns Playwright (server/runner.ts) ─► reporters/live-reporter.ts
   │                                    │  exports (xlsx/docx templates), Jira, Google Drive, backups
   │
   └── HTTP + SSE  ──────────────►  Melon Chat service (ai-terminal/service.ts, 127.0.0.1:3002)
                                        │  one `claude -p --input-format stream-json` or `codex app-server` per chat
                                        │  platform MCP tools (ai-terminal/platform-mcp.ts) → QA API
                                        │  per-start token + allowed origins

 Supervisor (ai-terminal/supervisor.ts, 127.0.0.1:3003) — `npm run platform`
   starts / restarts: QA API, dashboard UI (Vite), Melon Chat service
```

| Component | Folder | Tech | Port |
|---|---|---|---|
| Dashboard UI | `dashboard/` | React 18, TypeScript, Vite; xterm.js for the Shell tab | 5173 (dev) / served by API at 3001 when built |
| QA API | `server/` | Node.js, Express 5, `node:sqlite`, `xlsx`, `jszip`, `node-pty` | 3001 (`DASHBOARD_PORT`) |
| Melon Chat service | `ai-terminal/` | Node.js HTTP + Server-Sent Events, Claude Code / Codex CLIs | 3002 |
| Supervisor | `ai-terminal/supervisor.ts` | Node.js process manager | 3003 |
| Live reporter | `reporters/live-reporter.ts` | Playwright reporter, prints `@@KIND@@{json}` lines | — |
| Projects | `projects/<slug>/` | Playwright config, specs, page objects, data | — |

### 2.1 Projects (multi-tenancy)

Every application under test is a project in `projects/<slug>/`:

```
projects/<slug>/
  project.json          name, description, createdAt
  playwright.config.ts  Playwright projects: chromium (tests/), e2e, sanity, uam
  tests/                specs and page objects; helpers/blocked.ts; e2e/framework/
  test-cases/           optional workbook (sheet "Test Case") that seeds an empty project once
  data/                 git-ignored: dashboard.db, artifacts (screenshots), backups, ai-terminal chats + knowledge
```

- A new project is copied from `server/project-template/`.
- Every API request must name its project: header `x-melon-project: <slug>`, or `?project=<slug>` for images and downloads. A request without a project is refused.
- The slug is made from the name at creation and never changes, even when the project is renamed.
- **Start testing** (`dashboard/src/StartTesting.tsx`) is a form for a new project that only fills existing places: knowledge, the test data rows with `BASE_URL` / `TEST_USERNAME` / `TEST_PASSWORD`, then a new Melon Chat with the first prompt (the password is never in it). `server/start-testing.ts` calls a project new until the form was used (`meta.start_testing_used`) or it has test cases; after that the form asks to confirm, and a different website is saved next to the first one as `BASE_URL_2` / `TEST_USERNAME_2` / `TEST_PASSWORD_2` (then `_3`...), so the existing tests keep theirs.
- Deleting a project removes its whole folder (the UI asks the user to type the project name).

### 2.2 Runs

- `server/runner.ts` spawns `node node_modules/@playwright/test/cli.js test --config projects/<slug>/playwright.config.ts …` with the live reporter.
- **One run at a time across all projects** (one browser on one laptop). A second project's run is refused until the first finishes.
- A test belongs to a case when its title starts with the ID: `TC-001`, `E2E-001`, `SAN-001`, `UAM-001`.
- A skipped test (`test.skip(cond, reason)` or `blocked(reason)` from `tests/helpers/blocked.ts`) is stored as **Blocked**, never Passed.
- Before every run the project database is snapshotted to `data/backups/` (20 newest kept).
- The project's test data rows that have an automation variable (e.g. `BASE_URL`, `TEST_USERNAME`, `TEST_PASSWORD`) become environment variables of the run (read in `playwright.config.ts`). A value already set in the shell wins. The configured `baseURL` is always `BASE_URL`; specs for another website of the same project open `process.env.BASE_URL_2` (`_3`...) themselves.

| Track | Tab | Playwright project | IDs | Notes |
|---|---|---|---|---|
| SIT | Runs → SIT runs | `chromium` (everything outside e2e/, sanity/, uam/) | `TC-###` | Sets the test case status, Bugs & Blocked and the Test Report |
| Regression | Runs → Regression | `chromium` | `TC-###` | Own counter, results and issues; does not change SIT status unless promoted |
| E2E | Runs → E2E | `e2e` (`tests/e2e/**`) | `E2E-###` | Long journeys with stages (`tests/e2e/framework`), 60 min timeout |
| Sanity | Runs → Sanity | `sanity` (`tests/sanity/**`) | `SAN-###` | Short check after each deployment, 20 min timeout |
| Access | Runs → Access | `uam` | `UAM-###` | Role / permission checks |

### 2.3 After a failed run (Settings → Automation)

| Feature | Default | What it does |
|---|---|---|
| Sign-in retry | On (wait 2 min, 2 retries) | Cases that failed while signing in are rerun inside the same run after a wait |
| Auto-review | Off | Melon Chat starts one unattended Claude session that labels each failed case: app bug, automation issue, environment, unsure. Verdicts go to the case history |
| Auto-fix | Off (needs auto-review) | The session may edit `projects/<slug>/tests/**` only, verifies each fix by running that case, then reruns the failed cases. Never weakens an assertion; changes stay uncommitted and the diff is shown |
| Scheduled run | Off | One scheduled run per project (e.g. Sanity 08:00 weekdays) and an optional Teams/Slack webhook message (`server/schedule.ts`) |

Auto-review/fix runs without approval prompts; every tool call is decided by `ai-terminal/auto-fix-policy.ts` (allow-list: read the repo, edit the project's tests, run one Playwright case, `tsc --noEmit`, `test-case.cjs show`, `test-data.cjs`, `git diff/status`). Anything else is refused and listed in the report.

## 3. Installation and start-up

### 3.1 Requirements

- Windows, macOS or Linux; **Node.js 22+** (uses `node:sqlite` and `process.getBuiltinModule`).
- Git.
- For Melon Chat: Claude Code CLI (Claude subscription) and/or Codex CLI (`npm install -g @openai/codex`). Both can be installed from the dashboard (AI Integration).
- Playwright browsers: `npx playwright install chromium` once.

### 3.2 Install

```powershell
npm install
```

`postinstall` also installs and builds the dashboard (`dashboard/dist`, not kept in git).

Optional: copy `.env.example` to `.env` for Jira settings (they can also be set in Settings → Jira connection).

### 3.3 Start

| Command | Starts | Use when |
|---|---|---|
| `npm run platform` | Supervisor + QA API + dashboard UI + Melon Chat | Normal daily use (recommended) |
| `npm run server` | QA API + built UI on http://localhost:3001 | Without Melon Chat |
| `npm run dashboard` | API on :3001 and Vite UI with hot reload on :5173 | Developing the dashboard |
| `npm run ai-terminal` | Supervisor for the Melon Chat service only | Dashboard already running |
| `npm run dashboard:build` | Rebuilds `dashboard/dist` | After UI changes, when using `npm run server` |

Open **http://localhost:3001** (or :5173 in dev mode).

### 3.4 First run

1. **Step 1 · Connect Claude Code or Codex** — install and log in to at least one (AI Integration page shown inline). The page re-checks every 5 s.
2. **Step 2 · Create your first project** — name and optional description.
3. Fill **Project → Test data**: `BASE_URL` under Environments, the test account and password under Accounts. Or click **🚀 Start testing**, which fills these in and starts the AI.

### 3.5 Running tests without the dashboard

```powershell
npx playwright test --config projects/<slug>/playwright.config.ts
```

```powershell
npx playwright show-report projects/<slug>/playwright-report
```

`$env:HEADLESS='false'` shows the browser.

## 4. Configuration

| Where | What | Scope |
|---|---|---|
| `.env` (root) | `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN`, `JIRA_BOARD_ID`, `JIRA_BOARD_NAME`, `JIRA_JQL`, `JIRA_AC_FIELD`, `VITE_JIRA_PROJECT_KEY` | Platform (all projects) |
| `DASHBOARD_PORT` env var | API port (default 3001) | Platform |
| Project → Test data | Environments, accounts, input formats, sample values; rows with an automation variable become env vars of runs | Project |
| Settings → Automation | Sign-in retry, auto-review, auto-fix, schedule, webhook | Project |
| Settings → Export results | "Executed By" name, automation details in exports, RTM remarks | Project |
| Settings → Backup | Local folder and Google Drive backup, manual or scheduled | Project |
| Settings → Jira connection | Board, JQL, credentials (test button) | Platform |
| AI Integration | Claude Code / Codex install, login, updates, default engine, default mode, usage-limit auto-continue | Platform |
| `.claude/settings.json` | Claude Code permissions and hooks for this repo (e.g. deny edits to `data/**`) | Repo |

## 5. Data

All data lives in **SQLite**, one file per project: `projects/<slug>/data/dashboard.db`. `data/` folders are git-ignored — copy `projects/` to move to another machine, or use Settings → Backup.

| Area | Tables |
|---|---|
| Test cases | `test_cases`, `trashed_cases`, `locked_cases`, `case_groups`, `case_group_members`, `case_reviewed` |
| Runs (SIT) | `runs`, `results`, `status_override` |
| Bug & blocked history | `case_issues` (one permanent record per failing/blocked case), `case_events` (append-only; triggers reject UPDATE/DELETE), `bug_filed`, `bug_jira`, `bug_triage`, `bug_comments` |
| Regression | `regression_issues`, `regression_events`, `regression_override`, `regression_jira` |
| E2E / Sanity | suite tables created in `server/suite.ts` (scenarios, runs, stage results, changes) |
| Access (UAM) | `uam_cases`, `uam_changes` |
| User stories | `user_stories`, `user_story_changes`, `story_titles`, `sprints` |
| Test data | `test_data` |
| Reports & exports | `test_reports`, `test_report_corrections`, `test_report_date_corrections`, `test_report_defect_additions`, `case_exports`, `rtm_exports`, `test_scenario_sets` |
| Automation | `auto_reviews`, `meta` |

Key rules:

- **The dashboard is the source of truth for test cases.** A workbook in `test-cases/` only seeds an empty project once. `POST /api/import` is add-only.
- Every edit to a case is kept with its reason, changed fields and before/after text.
- Deleting a case moves it to the Trash; its ID stays reserved and it can be restored.
- Nothing is dropped from the bug & blocked history when a case stops failing.

Melon Chat data: `projects/<slug>/data/ai-terminal/` (chats as JSON, knowledge documents in `context/`), `data/ai-terminal/` (preferences, logs). Secrets in tool output are masked before storage.

## 6. API reference (QA API, `http://127.0.0.1:3001/api`)

All routes need `x-melon-project` (except `/api/projects`). JSON in and out.

| Area | Routes |
|---|---|
| Projects | `GET/POST /projects`, `PUT/DELETE /projects/:slug` |
| Test cases | `GET /test-cases`, `GET /test-case-fields`, `GET/PUT /test-cases/:id` (`{fields, reason}`), `POST /test-cases`, `GET /test-cases/:id/history`, `GET /test-cases/:id/timeline`, `POST /test-cases/:id/notes`, `PUT /test-cases/:id/result` (`Passed/Failed/Blocked/Not Run`), `DELETE /test-cases/:id/result`, `PUT /test-cases/locked`, `PUT /test-cases/:id/reviewed` |
| Trash | `GET /trash`, `POST /test-cases/:id/trash`, `DELETE /trash/:id` (restore) |
| Groups | `GET/POST /groups`, `PUT/DELETE /groups/:id`, `POST /groups/assign` (`{ids, groupIds, remove?}`). Every project database gets Regression, Happy Path, Performance, Security and Edge once (`PREMADE` in `server/groups.ts`, `meta.premade_groups`) |
| Import / export | `POST /import`, `POST /import/upload`, `GET /export`, `GET /case-exports`, `GET /case-exports/:id/file` |
| Runs (SIT) | `GET/POST /runs`, `GET /runs/:id`, `POST /runs/:id/rerun`, `POST /runs/cancel`, `POST /runs/:id/trace/:caseId`, `GET /status` |
| Auto-review | `GET/POST /runs/:id/auto-review`, `GET /auto-review/next`, `POST /auto-review/:id/start`, `POST /auto-review/:id/finish` |
| Regression | `GET /regression`, `POST /regression/runs`, `GET /regression/runs/:id/report`, `/regression/cases/:id/{timeline,result,notes,jira,promote}` |
| E2E / Sanity | `GET /e2e` and `/sanity` (+ `/fields`, `/export`, `/runs`, `/import`, `/runs/:id`, `/scenarios`, `/scenarios/:id[/runs,/changes]`, `/renumber`), `GET /sanity/test-report` |
| Access | `GET /uam`, `POST /uam/runs`, `GET /uam/runs/:id`, `GET /uam/fields`, `GET/PUT /uam/cases/:id`, `POST /uam/cases`, `GET /uam/cases/:id/changes` |
| Bugs & blocked | `GET /bugs`, `GET /issues`, `PUT /bugs/:id/filed`, `PUT /bugs/:id/jira`, `GET /bugs/:id/jira/draft`, `POST /bugs/:id/jira/create` |
| Stories | `GET /stories`, `GET /user-stories`, `GET/PUT/DELETE /user-stories/:code`, `POST /user-stories/:code/rename`, `POST /user-stories/sprints/sync`, `POST /reports/daily` |
| Reports | `/test-scenarios[...]`, `/rtm/plan`, `/rtm/export`, `/rtm-exports`, `/test-report/{plan,export,lock}`, `/test-reports[...]`, `/test-data-export/{plan,export}`, `/defect-tracker/{plan,export}` |
| Test data | `GET/POST /test-data`, `PUT/DELETE /test-data/:id` |
| Knowledge | `GET/POST /knowledge`, `DELETE /knowledge/:id`, `GET /knowledge/:id/{preview,raw}` |
| Settings | `/settings/jira` (+ `/test`), `/settings/export`, `/settings/automation` (+ `/test-webhook`), `/backup`, `/backup/settings`, `/backup/run`, `/backup/file/:name` |
| Jira | `GET /jira/boards`, `/jira/issues`, `/jira/bugs`, `/jira/issues/:key` |
| Melon Chat | `GET /ai-terminal/status`, `POST /ai-terminal/start` |
| Other | `GET /readiness` |

The source of truth for routes is `server/index.ts`.

## 7. Melon Chat

- Each conversation runs one CLI process in the repo root: `claude -p --input-format stream-json --output-format stream-json` (resumed with `--resume <session id>`), or `codex app-server` (JSON-RPC over stdio, `ai-terminal/codex-session.ts`).
- Chats belong to the project open in the side menu; their tools (test cases, test data, user stories, E2E, UAM) act on that project.
- Permission requests appear as **approval cards**. "Always allow" lasts for that session only. Edits to `data/**` and `projects/*/data/**` are always denied (Codex: by instructions only).
- **Modes**: permission modes map to Claude Code modes or Codex approval/sandbox policies (`untrusted`, `on-request`, read-only for Plan).
- **Project knowledge**: reference documents (PDF, Word, Excel, PowerPoint, CSV, Markdown, text, images, ≤ 50 MB) uploaded in Project → Knowledge or the chat's right panel. Claude opens one only when asked.
- **Usage limit**: a chat stopped by the Claude usage limit waits for the reset and continues by itself (can be turned off in AI Integration).
- **Restarts**: UI changes reload by themselves; `server/*.ts` changes need a QA API restart (automatic under `npm run platform` when no run is active); restarting the Melon Chat itself always asks first.
- CLI helpers used by the assistant: `ai-terminal/tools/*.cjs` (`test-case.cjs`, `test-data.cjs`, `user-story.cjs`, `e2e.cjs`, `uam.cjs`, `check-ui.cjs`, `chat-bench.cjs`).

## 8. Security

- All services bind to `127.0.0.1` only. The QA API has no authentication: never expose it to a network (no port forwarding, no `0.0.0.0`).
- The Melon Chat service requires an allowed `Origin`/`Host` and a per-start token.
- No AI API key is stored: Claude Code and Codex keep their own logins.
- Jira API token is stored in `.env` / project settings on this machine; `.env` is git-ignored.
- Test passwords are stored in the project database (`data/`, git-ignored) and masked in chat output.
- The `>_ Shell` tab is a real terminal on this computer (`node-pty`): anyone at the dashboard can run commands.

## 9. Testing the platform

```powershell
npm run test:ai-terminal
```

Runs `ai-terminal/test/*.test.ts` with Node's test runner (fake Claude/Codex/QA API in `ai-terminal/test/`). Type-check:

```powershell
npx tsc --noEmit -p .
```

## 10. Backups and recovery

- Automatic: a snapshot of `dashboard.db` in `projects/<slug>/data/backups/` when the project is first opened and before each run (20 newest kept).
- Settings → Backup: copy to a local folder and/or Google Drive, by hand or on a schedule; files can be downloaded from the same page.
- To restore: stop the platform, replace `projects/<slug>/data/dashboard.db` with the backup copy, start again.

## 11. Version control

- The code is a git repository; work on `main` or a feature branch, commit with a clear message.
- **Not in git** (see `.gitignore`): `node_modules/`, `.env`, `.auth/`, `test-results/`, `playwright-report/`, `data/` (all project databases, chats, screenshots), `dashboard/dist/`.
- **`projects/` is not in git either** (since 2026-12-18): each person keeps their own projects (specs, config and data) on their computer. Copy the whole `projects/<slug>/` folder to move or share one (Settings → Backup saves only its database, not its tests or config); a new project is created from `server/project-template/`.
- System version: `version` in `package.json` (currently 1.0.0). Raise it with each release (`npm version patch|minor|major` creates the commit and tag).
- Documentation versions: the "Document history" table at the top of this file and of the user manual. Update them in the same commit as the change.

## 12. Troubleshooting

| Problem | Cause / fix |
|---|---|
| Dashboard shows "Projects could not be loaded" | QA API is not running: start `npm run platform` or `npm run server` |
| "Melon Chat service is not running" | Click **Start Melon Chat service** on the Melon Chat tab, or run `npm run ai-terminal` |
| "A run of project X is in progress" | Only one run at a time across projects: wait or stop that run |
| Every case Blocked/Failed on sign-in | Check Project → Test data: `BASE_URL`, test account, password; sign-in retry waits and reruns |
| Case shows "Not Automated" | No Playwright test title starts with that case ID |
| UI changes not visible with `npm run server` | Run `npm run dashboard:build` |
| Supervisor stops restarting a service | 5 crashes in 2 minutes: fix the error, then restart `npm run platform` |
| Jira errors on User stories | Settings → Jira connection: choose a board and press Test connection |
| Port 3001 already in use | Another copy is running, or set `DASHBOARD_PORT` |
