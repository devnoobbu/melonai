import { TestInfo } from '@playwright/test';
import { Journey } from './journey';

/**
 * Runs one E2E or Sanity scenario: its stages (see journey.ts), then the outcome. Call it from a test whose title starts
 * with the scenario ID, e.g.
 *   test('E2E-001 Sign in and create a record', async ({ page }, testInfo) => runJourney(testInfo, 'E2E-001', async (j) => {
 *     j.state.__page = page; // a stage that breaks gets a screenshot of this page
 *     await j.stage('Sign in', async () => { await page.goto('/'); ... });
 *     await j.stage('Create a record', async (s) => { await s.check('saved message shows', () => expect(...).toBeVisible()); });
 *   }));
 * Specs go in tests/e2e/ (E2E tab) or tests/sanity/ (Sanity tab).
 */
export async function runJourney(testInfo: TestInfo, id: string, body: (j: Journey) => Promise<void>) {
  const j = new Journey(testInfo, id);
  await body(j);
  j.finish();
}
