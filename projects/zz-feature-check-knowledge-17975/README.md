# zz feature check knowledge 1797525491319

A Melon QA project. Everything in this folder belongs to this project only:

- Settings (`BASE_URL`, the test account...) are the project's test data (dashboard, Test data tab), stored in `data/dashboard.db`. `playwright.config.ts` turns every item with an automation variable into that environment variable.
- `playwright.config.ts`: the Playwright projects the dashboard runs: `chromium` (Test cases tab), `e2e`, `sanity` and `uam`.
- `tests/`: the automation. A test case is "automated" when a test's title starts with its ID, e.g. `test('TC-001 Sign in', ...)`.
  - `tests/e2e/`, `tests/sanity/`: scenarios built with `tests/e2e/framework` (`runJourney`, stages and checks).
  - `tests/uam/`: access / role cases (UAM-001...).
  - `tests/helpers/blocked.ts`: `blocked(reason)` marks a case Blocked instead of passing it.
- `data/`: this project's dashboard database, run screenshots, exports and Melon Chat chats. It is git-ignored.

Run the tests from the dashboard, or from this folder with `npx playwright test`.
