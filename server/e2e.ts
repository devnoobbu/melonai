import { createSuite } from './suite';

// E2E track. End-to-end scenarios (E2E-001, E2E-002, ...) are journeys across several app modules: setup, ordering,
// approval, printing, posting, transfer, replacement, corrections and the reports / audit trail that must agree at the end.
// They are NOT test cases: see server/suite.ts (shared with the Sanity suite) for how scenarios, runs (runs.track = 'e2e',
// E2E run #n), stage results and the append-only change history are kept. Specs: tests/e2e/.
export const e2e = createSuite({ key: 'e2e', prefix: 'E2E', label: 'E2E', dir: 'e2e' });
