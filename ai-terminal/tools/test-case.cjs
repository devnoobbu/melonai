#!/usr/bin/env node
/**
 * Read or change a test case in the QA dashboard (the source of truth for test cases; the workbook is not used).
 *
 *   node ai-terminal/tools/test-case.cjs show TC-164
 *   node ai-terminal/tools/test-case.cjs update TC-164 <patch.json>
 *   node ai-terminal/tools/test-case.cjs create <new.json>
 *
 * patch.json: { "reason": "why", "fields": { "steps": "1. ...\n2. ...", "expected": "..." } }
 * new.json:   { "reason": "why", "fields": { "module": "...", "name": "...", ... }, "id": "TC-300" (optional) }
 * Fields: module, feature, name, description, preconditions, environment, test_data, steps, expected, priority,
 * requirement_ids, defect_ids, notes. Every change is recorded in the case history with the old and new text.
 */
const fs = require('node:fs');

const BASE = `http://127.0.0.1:${process.env.DASHBOARD_PORT || 3001}/api`;
// The Melon QA project to work on: set by the AI Terminal for each chat (or MELON_PROJECT=<slug> by hand).
const PROJECT = process.env.MELON_PROJECT || '';
const [cmd, a, b] = process.argv.slice(2);

async function call(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { 'content-type': 'application/json', 'x-melon-project': PROJECT }, body: body && JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `${res.status} ${res.statusText}`);
  return json;
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

(async () => {
  if (cmd === 'show' && a) return console.log(JSON.stringify(await call('GET', `/test-cases/${a}`), null, 2));
  if (cmd === 'update' && a && b) {
    const p = readJson(b);
    return console.log(JSON.stringify(await call('PUT', `/test-cases/${a}`, { fields: p.fields, reason: p.reason })));
  }
  if (cmd === 'create' && a) {
    const p = readJson(a);
    return console.log(JSON.stringify(await call('POST', '/test-cases', { fields: p.fields, reason: p.reason, id: p.id })));
  }
  console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
  process.exitCode = 1;
})().catch((e) => { console.error(`Error: ${e.message}`); process.exitCode = 1; });
