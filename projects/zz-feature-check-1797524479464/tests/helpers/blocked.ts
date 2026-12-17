import { test } from '@playwright/test';

/**
 * Marks the running test case as Blocked: the check cannot be performed (missing feature, missing test account,
 * backend error, ...). A skipped test is never counted as passed: the dashboard records it as Blocked and shows
 * this reason as the comment.
 */
export function blocked(reason: string): never {
  test.skip(true, reason);
  throw new Error(reason); // unreachable: test.skip(true) stops the test
}
