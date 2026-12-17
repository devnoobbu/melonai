import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import dotenv from 'dotenv';

// This project's own settings (BASE_URL, accounts...) are in the .env next to this file.
dotenv.config({ path: path.join(__dirname, '.env') });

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
