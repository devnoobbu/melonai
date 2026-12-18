import { db } from './db';

// The dashboard's Start testing form (dashboard/src/StartTesting.tsx) is offered once per project: until it was used, and
// only while the project has no test cases (a project that has them is already being tested).
const KEY = 'start_testing_used';

export const startTestingAvailable = () =>
  !db.prepare('SELECT 1 FROM meta WHERE key = ?').get(KEY) && !db.prepare('SELECT 1 FROM test_cases LIMIT 1').get();

export function markStartTestingUsed() {
  db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(KEY, new Date().toISOString());
}
