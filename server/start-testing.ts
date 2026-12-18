import { db } from './db';

// The dashboard's Start testing form (dashboard/src/StartTesting.tsx) is meant for a new project: not used yet and no test
// cases. Otherwise the project is already being tested, and the form asks to confirm before it starts.
const KEY = 'start_testing_used';

export const startTestingAvailable = () =>
  !db.prepare('SELECT 1 FROM meta WHERE key = ?').get(KEY) && !db.prepare('SELECT 1 FROM test_cases LIMIT 1').get();

export function markStartTestingUsed() {
  db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(KEY, new Date().toISOString());
}
