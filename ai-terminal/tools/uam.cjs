#!/usr/bin/env node
/**
 * Read or change User Access Management cases (UAM-001..., the Access tab; kept apart from the test cases).
 *
 *   node ai-terminal/tools/uam.cjs list
 *   node ai-terminal/tools/uam.cjs show UAM-001
 *   node ai-terminal/tools/uam.cjs create <new.json>
 *   node ai-terminal/tools/uam.cjs update UAM-001 <patch.json>
 *
 * new.json:   { "reason": "why", "fields": { "area": "...", "role": "...", "name": "...", ... }, "id": "UAM-010" (optional) }
 * patch.json: { "reason": "why", "fields": { "steps": "...", "expected": "..." } }
 * Fields: area, role, name, description, preconditions, test_data, steps, expected, priority, requirement_ids, notes,
 * status (Draft | Ready | Needs update). Every change is kept in the case history with the old and new text.
 * list columns: id, status, auto/manual (a test in tests/uam), last Access run result, area, role, name.
 */
const fs = require('node:fs');
const BASE = `http://127.0.0.1:${process.env.DASHBOARD_PORT || 3001}/api/uam`;
// The Melon QA project to work on: set by the AI Terminal for each chat (or MELON_PROJECT=<slug> by hand).
const PROJECT = process.env.MELON_PROJECT || '';
const [cmd, a, b] = process.argv.slice(2);
async function call(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { 'content-type': 'application/json', 'x-melon-project': PROJECT }, body: body && JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `${res.status} ${res.statusText}`);
  return json;
}
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
(async () => {
  if (cmd === 'list') return (await call('GET', '')).cases.forEach((c) => console.log(`${c.id}\t${c.status}\t${c.automated === undefined ? '' : c.automated ? 'auto' : 'manual'}\t${c.last_status ?? '-'}\t${c.area}\t${c.role}\t${c.name}`));
  if (cmd === 'show' && a) return console.log(JSON.stringify(await call('GET', `/cases/${a}`), null, 2));
  if (cmd === 'create' && a) { const p = readJson(a); return console.log(await call('POST', '/cases', { fields: p.fields, reason: p.reason, id: p.id })); }
  if (cmd === 'update' && a && b) { const p = readJson(b); return console.log(await call('PUT', `/cases/${a}`, { fields: p.fields, reason: p.reason })); }
  console.log('Usage: uam.cjs list | show UAM-001 | create <new.json> | update UAM-001 <patch.json>');
})().catch((e) => { console.error(e.message); process.exit(1); });
