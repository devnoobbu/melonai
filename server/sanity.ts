import { createSuite } from './suite';
import { e2e } from './e2e';

// Sanity track. Sanity scenarios (SAN-001, SAN-002, ...) are a short check after each Dev deployment that the build is
// usable: every role can sign in, the main screens open and each core transaction still saves, prints, approves and posts
// once. They go one step at a time and stop early; the long multi-module reconciliation is the E2E suite's job. Kept like
// the E2E scenarios (server/suite.ts): own table, tab, runs (runs.track = 'sanity', Sanity run #n) and stage results.
// Specs: tests/sanity/, built on the E2E framework (tests/e2e/framework).
export const sanity = createSuite({ key: 'sanity', prefix: 'SAN', label: 'Sanity', dir: 'sanity' });

/** The scenario suite a run track belongs to (null for SIT and regression runs). */
export const suiteFor = (track: string) => (track === 'e2e' ? e2e : track === 'sanity' ? sanity : null);
