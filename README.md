# Melon QA

A local QA platform for several applications at once: a dashboard for test cases, runs, bugs and reports, a Melon Chat (Claude Code / Codex) that works in this repository, and Playwright + TypeScript automation for each application under test.

## Projects
Each application you test is a **project**. The side menu of the dashboard lists them (« / » collapses and expands it); **＋ New project** adds one. A new project starts empty and has everything of its own: test cases, run history, Regression, E2E, Sanity, Access (UAM), bugs, QA updates, user stories, test data, settings, backups and Melon Chat chats and knowledge. Nothing is shared between projects except the platform code and the platform settings in the root `.env` (Jira).

```
projects/<name>/
  playwright.config.ts  Playwright projects: chromium (tests/), e2e, sanity, uam
  tests/                the specs and page objects of this project
  test-cases/           optional: a workbook (sheet "Test Case") that seeds an empty project
  data/                 dashboard.db (incl. test data: BASE_URL, TEST_USERNAME, TEST_PASSWORD...), runs, screenshots, backups, Melon Chat chats and knowledge (git-ignored)
  project.json          name, description, created
```
- Every request names its project (header `x-melon-project`, or `?project=` for images and downloads); a request with no project is refused.
- **🚀 Start testing** (top right, best for a new project; one that is already being tested asks you to confirm first): a form for the website, a test login, notes and documents. It saves them in Test data and Knowledge and opens a Melon Chat that discovers the website, writes the test cases, automates and runs them.
- Runs take turns across projects: while one project runs, another project's run waits to be started.
- The folder name (slug) is made from the project name when you add it and does not change when you rename the project.

## Setup
1. `npm install` (also installs and builds the dashboard; the built UI in `dashboard/dist` is not kept in git). `npm run platform` does this for you on its first run, when dependencies are missing; after pulling new dependencies, run `npm install` again.
2. Optional: copy `.env.example` to `.env` for the platform settings (Jira). They can also be set on the Settings page.
3. Start the dashboard (below). On a new install the first screen sets up the AI login: install and log in to Claude Code or Codex (at least one; one login shared by every project, under AI Integration in the side menu). Then add a project and fill in its Test data tab (the application under test: `BASE_URL` under Environments, the test account and password under Accounts). The project's name and description are used in reports and AI prompts.

## Dashboard
```
npm run dashboard:build   # rebuild the UI after changes (npm install builds it), then open http://localhost:3001
npm run server            # API + built UI + SQLite (projects/<name>/data/dashboard.db)
npm run dashboard         # dev mode: API on :3001, UI with hot reload on :5173
```
- **The dashboard is the source of truth for test cases.** `projects/<name>/test-cases/*.xlsx` (sheet "Test Case") only seeds an empty project the first time it is opened. After that, cases are edited (✏ Edit in a case's drawer) and added (＋ New test case) in the dashboard. `POST /api/import` is add-only: it adds IDs that are not in the dashboard yet and never overwrites a case.
- Every edit is kept in the case's history with the reason, the changed fields and the before/after text (`PUT /api/test-cases/:id` `{ fields, reason }`, `POST /api/test-cases` for a new case; editable fields: `GET /api/test-case-fields`).
- **Export results** builds the workbook from the dashboard: every non-trashed case with its current text and latest result. Only the look (styles, Test Summary sheet, dropdowns) comes from `server/templates/test-case-layout.xlsx`; its rows are ignored. The exported file is the up-to-date copy.
- A case is "automated" when a spec has a test whose title starts with its ID, e.g. `test('TC-122 Verify ...')`.
- Every run is stored separately (status per case, duration, error, failure screenshot). One run at a time, across all projects.

## Melon Chat (Claude Code)
The **✨ Melon Chat** tab is a chat interface to the official Claude Code CLI, signed in with your Claude subscription (no API key). Claude works in this repository: it reads, edits and creates files, runs commands and tests, and can maintain this dashboard itself. **AI Integration** (side menu, shared by every project) → **Claude Code Setup Manager** detects, installs (official installer), logs in (`claude auth login`) and updates the CLI.

```
npm run ai-terminal     # Melon Chat service only (keep running the dashboard as before)
npm run platform        # QA API + dashboard UI + Melon Chat under one supervisor (lets Claude restart the API after backend changes)
npm run test:ai-terminal
```
- The service (`ai-terminal/service.ts`, 127.0.0.1:3002) is a separate process from the QA API, so the dashboard works without it and the terminal survives API restarts. The browser needs an allowed origin and a per-start token; nothing listens beyond localhost. It can also be started from the Melon Chat tab ("Start Melon Chat service").
- `ai-terminal/supervisor.ts` (127.0.0.1:3003) runs and restarts the services; a service that keeps crashing is left stopped after 5 exits in 2 minutes, and requested restarts are capped at 4 per 5 minutes.
- **Per project:** the Melon Chat shows the chats of the project open in the side menu. Each chat belongs to that project: its instructions name the project and its folder, its tools (test cases, test data, user stories, E2E, UAM) work on that project, and it is stored in `projects/<name>/data/ai-terminal/`.
- One assistant for both the test automation (`projects/<name>/tests/`, the application under test) and the dashboard itself (dashboard/, server/, ai-terminal/): it works out from the request where a change belongs, says where it is changing things, and asks a short multiple-choice question when the request is ambiguous.
- Each conversation runs one `claude -p --input-format stream-json --output-format stream-json` process in the repo root. Permission prompts appear as approval cards; "Always allow" lasts for that session only. Edits to `data/**` and `projects/*/data/**` (the QA databases) are always denied. Models come from the CLI itself; changing the model calls the CLI's `set_model`. Conversations resume with `--resume <session id>`.
- **Restarts:** dashboard UI changes reload by themselves (Vite). `server/*.ts` changes need a QA API restart: automatic when it runs under `npm run platform` and nothing is running, approval required while an automation run is active (or when automatic restarts are off), manual steps otherwise. Restarting the Melon Chat itself always asks first (it ends the current Claude turn) and goes through the supervisor; changes to `supervisor.ts` need a manual restart.
- **Usage limit:** a Claude chat stopped by the session or usage limit waits for the reset and then continues by itself (the wait survives a service restart). The notice in the chat offers "Continue now" and "Do not continue"; sending a message also replaces the wait. It needs the Melon Chat service running, and can be turned off in AI Integration → Claude Code Setup Manager.
- **Project knowledge:** upload reference documents (approved BRD, specs, screenshots; PDF, Word, Excel, PowerPoint, CSV, Markdown, text, images, up to 50 MB) in the Melon Chat's right panel. They are kept per project in `projects/<name>/data/ai-terminal/context` (git-ignored; Word/Excel/PowerPoint also get a text copy Claude can read). Claude's instructions only list them with their descriptions: it opens a document when you ask it to refer to one, not on every task.
- Test cases: ask it to align a test case with the automation (e.g. "TC-164 steps changed, update the test case to match the script"). It shows the fields it would change and, once you agree, updates them in the dashboard with `node ai-terminal/tools/test-case.cjs update <id> <patch.json>` (an approval card appears). The change shows up in the case history. It never edits the workbook.
- Data: `projects/<name>/data/ai-terminal/` (the project's conversations as JSON and its knowledge); `data/ai-terminal/` (preferences, logs). Secrets in tool output are masked before storage. Nothing is written to `dashboard.db`.
- **Codex engine:** each chat can run on the OpenAI Codex CLI instead of Claude Code (engine picker next to the model; fixed once the chat has messages; default engine in AI Integration → **Codex Setup Manager**, which also installs `npm install -g @openai/codex`, logs in with `codex login` and updates it). A Codex chat runs one `codex app-server` process (JSON-RPC over stdio, `ai-terminal/codex-session.ts`) with the same system prompt (plus a short tool mapping), the same platform MCP tools, streamed answers, approval cards for commands and file changes ("Always allow" = Codex's accept-for-session), stop, and resume of the saved thread. Permission modes map to Codex's approval policy / sandbox (`untrusted`, `on-request` in the workspace sandbox, read-only for Plan); changing the mode restarts the app-server on the same thread at the next message. Codex has no background commands and no per-path deny rules: `data/**` is protected by its instructions, not by a rule.

## After a failed run: sign-in retry, auto-review, auto-fix (Settings → Automation)
- **Sign-in retry** (on by default): when cases fail on signing in to the app (setup failed, or the error mentions the sign-in, the username or password field, the session token or an SSO page such as PingOne), the run stays "running", waits (default 2 min) and reruns only those cases inside the same run, up to N times (default 2). Stop ends the wait.
- **Auto-review** (off by default): after a failed run, the Melon Chat starts one unattended Claude session ("Auto-review – run #N" in its history) that labels each failed case: app bug, automation issue, environment or unsure. Each verdict also goes into the case history. Run history → the run shows the report. "Review now" / "Review & fix" start one by hand.
- **Auto-fix** (off by default, needs auto-review): the session may fix automation issues in the run's project, `projects/<name>/tests/` only, and verifies each fix by running that one case; afterwards the run's failed cases are rerun. It must never weaken an assertion. Its changes stay uncommitted and the report shows their exact diff.
- **No approval prompts:** the session runs with user-level settings only (the project's broad allow rules are not loaded; the security guard hook is) and every tool request is answered at once by `ai-terminal/auto-fix-policy.ts`. Allowed: reading the repository, editing `projects/<name>/tests/**`, `npx playwright test --config projects/<name>/playwright.config.ts projects/<name>/tests/<file>.spec.ts -g "TC-…"`, `npx tsc --noEmit -p .`, `test-case.cjs show`, `test-data.cjs`, `git diff/status`. Everything else is refused and listed in the report. Reviews and runs never overlap.

## Tests only
Run a project's tests without the dashboard:
```
npx playwright test --config projects/<name>/playwright.config.ts
npx playwright show-report projects/<name>/playwright-report
```
The config reads the project's test data from `projects/<name>/data/dashboard.db` (`HEADLESS=false` in the shell shows the browser).

## Test suite
Every test case in a project has a test whose title starts with its ID (`test('TC-001 Sign in with a valid account', ...)`) in that project's `tests/`. A new project gets the helpers only: `tests/helpers/blocked.ts` and the E2E journey framework in `tests/e2e/framework/` (see the project's README.md). Write the specs and page objects for your application there, or ask the Melon Chat to.

**Bug & blocked history.** Nothing is ever dropped when a case stops failing or stops being blocked. Every Failed / Blocked case gets a permanent record (`case_issues`): first and last run it was seen, how many runs, whether it was resolved (and in which run), and how often it came back. Every change (opened, reopened, resolved, reclassified by a tester, manual correction, note, ticket mark) is appended to `case_events`; SQLite triggers reject UPDATE/DELETE on them. See the **Bug & blocked history** tab, and the **Case history** timeline in a test case's drawer (where you can also add notes). `projects/<name>/data/backups/` keeps the 20 newest snapshots of the project's database (taken when it is first opened and before each run); `data/` is git-ignored, so copy `projects/` if you move machines.

**Passed / Failed / Blocked.** A skipped test is never counted as passed: it is stored as *Blocked* and the skip reason (`test.skip(cond, reason)` or `blocked(reason)` from the project's `tests/helpers/blocked.ts`) is shown as the comment in the dashboard. When the missing feature, account or data exists, replace the test body with a real check.
