import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';
// Not `import ... from 'node:sqlite'`: Playwright's TypeScript loader cannot load that built-in (config fails to load on Node 22).
const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

// This project's settings (BASE_URL, TEST_USERNAME, TEST_PASSWORD...) are its test data, in data/dashboard.db (Test data tab):
// every item with an automation variable becomes that environment variable. One set in the shell wins.
try {
  const db = new DatabaseSync(path.join(__dirname, 'data', 'dashboard.db'), { readOnly: true });
  for (const r of db.prepare("SELECT env, value, secret_env, secret FROM test_data WHERE env != '' OR secret_env != ''").all() as Record<string, string>[]) {
    if (r.env) process.env[r.env] ??= r.value;
    if (r.secret_env) process.env[r.secret_env] ??= r.secret;
  }
  db.close();
} catch { /* no database yet: open the project in the dashboard once */ }

export default defineConfig({
  testDir: './tests',
  // Dashboard runs get their own folder: Playwright wipes outputDir at the start of every run.
  outputDir: process.env.PW_OUTPUT_DIR || 'test-results',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: process.env.BASE_URL,
    headless: process.env.HEADLESS !== 'false',
    actionTimeout: 15_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    // Test cases tab (TC-001...): every spec outside e2e/, sanity/ and uam/.
    { name: 'chromium', testIgnore: /[\\/](e2e|sanity|uam)[\\/]/, use: { ...devices['Desktop Chrome'] } },
    // E2E tab (E2E-001...): long journeys built with tests/e2e/framework.
    { name: 'e2e', testMatch: /[\\/]e2e[\\/].*\.spec\.ts$/, timeout: 60 * 60_000, use: { ...devices['Desktop Chrome'] } },
    // Sanity tab (SAN-001...): the short after-deployment check, same framework.
    { name: 'sanity', testMatch: /[\\/]sanity[\\/].*\.spec\.ts$/, timeout: 20 * 60_000, use: { ...devices['Desktop Chrome'] } },
    // Access tab (UAM-001...): role and permission checks.
    { name: 'uam', testMatch: /[\\/]uam[\\/].*\.spec\.ts$/, timeout: 15 * 60_000, use: { ...devices['Desktop Chrome'] } },
  ],
});
