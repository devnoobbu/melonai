#!/usr/bin/env node
/**
 * Read the tester's test data from the QA dashboard (Test data tab): accounts, environments, input formats, sample values.
 * Check it before inventing data; when something is not there, choose sensible data yourself.
 *
 *   node ai-terminal/tools/test-data.cjs                  all items
 *   node ai-terminal/tools/test-data.cjs "Input formats"  one category (Accounts, Environments, Input formats, Sample values, Other)
 *
 * Passwords are shown as saved. `[VAR]` = the environment variable the automation gets it as (e.g. BASE_URL, TEST_PASSWORD).
 */
const BASE = `http://127.0.0.1:${process.env.DASHBOARD_PORT || 3001}/api`;
// The Melon QA project to work on: set by the Melon Chat for each chat (or MELON_PROJECT=<slug> by hand).
const PROJECT = process.env.MELON_PROJECT || '';
const want = process.argv[2]?.toLowerCase();

(async () => {
  const res = await fetch(`${BASE}/test-data`, { headers: { 'x-melon-project': PROJECT } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const { items } = await res.json();
  const list = items.filter((d) => !want || d.category.toLowerCase() === want);
  if (!list.length) return console.log(want ? `No test data in "${process.argv[2]}".` : 'No test data saved.');
  let last = '';
  for (const d of list) {
    if (d.category !== last) console.log(`\n## ${(last = d.category)}`);
    console.log(`- ${d.label}${d.value ? `: ${d.value}` : ''}${d.env ? ` [${d.env}]` : ''}${d.secret ? ` | password: ${d.secret}` : ''}${d.secret_env ? ` [${d.secret_env}]` : ''}`);
    if (d.notes) console.log(`  ${d.notes.replace(/\n/g, '\n  ')}`);
  }
})().catch((e) => { console.error(`Error: ${e.message}`); process.exitCode = 1; });
