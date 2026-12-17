#!/usr/bin/env node
/**
 * Read or change the E2E scenarios of the QA dashboard (E2E tab; they are not test cases).
 * Put "sanity" first to work on the Sanity tab instead (SAN-001...): node ai-terminal/tools/e2e.cjs sanity list
 *
 *   node ai-terminal/tools/e2e.cjs list
 *   node ai-terminal/tools/e2e.cjs show E2E-002            the scenario + its latest stage results
 *   node ai-terminal/tools/e2e.cjs update E2E-002 <patch.json>
 *   node ai-terminal/tools/e2e.cjs create <new.json>
 *   node ai-terminal/tools/e2e.cjs run <runId>              stage results of one E2E run (runs.id, not the E2E run #)
 *   node ai-terminal/tools/e2e.cjs renumber <map.json>      change IDs (runs, stages and history follow); rename the spec titles too
 *   node ai-terminal/tools/e2e.cjs import <run.json>        record a command-line run as a finished E2E run (nothing re-runs)
 *
 * run.json:   { "scenarioId": "E2E-004", "status": "Failed", "startedAt": "...", "finishedAt": "...", "error": "...",
 *               "note": "...", "log": "...", "stages": [{ "seq": 1, "name": "...", "status": "Passed", "detail": "",
 *               "knownIssue": "", "checks": [{ "name": "...", "status": "Failed", "detail": "" }], "durationMs": 1000 }] }
 * map.json:   { "reason": "why", "map": { "E2E-008": "E2E-007", "E2E-007": "E2E-012" } }
 * patch.json: { "reason": "why", "fields": { "stages": "1. ...\n2. ...", "known_issues": "..." } }
 * new.json:   { "reason": "why", "fields": { "title": "...", "area": "...", ... }, "id": "E2E-010" (optional) }
 * Fields: title, area, objective, preconditions, test_data, stages, expected, stories, known_issues, priority, notes,
 * enabled (true = included in "Run all included"). Every change is kept in the scenario's change history.
 */
const fs = require('node:fs');

const BASE = `http://127.0.0.1:${process.env.DASHBOARD_PORT || 3001}/api`;
// The Melon QA project to work on: set by the AI Terminal for each chat (or MELON_PROJECT=<slug> by hand).
const PROJECT = process.env.MELON_PROJECT || '';
const argv = process.argv.slice(2);
const SUITE = argv[0] === 'sanity' ? (argv.shift(), 'sanity') : 'e2e';
const LABEL = SUITE === 'sanity' ? 'Sanity' : 'E2E';
const [cmd, a, b] = argv;

async function call(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { 'content-type': 'application/json', 'x-melon-project': PROJECT }, body: body && JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `${res.status} ${res.statusText}`);
  return json;
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const stageLines = (stages) => stages.map((s) => `  ${s.seq}. [${s.status}] ${s.name}${s.known_issue ? ` (${s.known_issue})` : ''}${s.detail ? `\n     ${s.detail.replace(/\n/g, '\n     ')}` : ''}`).join('\n');

(async () => {
  if (cmd === 'list') {
    const { scenarios } = await call('GET', `/${SUITE}`);
    for (const s of scenarios) console.log(`${s.id} [${s.last_status ?? (s.automated ? 'not run' : 'not automated')}]${s.enabled ? '' : ' (not in Run all)'} ${s.area}: ${s.title}`);
    return;
  }
  if (cmd === 'show' && a) {
    const { scenarios } = await call('GET', `/${SUITE}`);
    const s = scenarios.find((x) => x.id === a.toUpperCase());
    if (!s) throw new Error(`${a} not found`);
    const { stages_result, ...rest } = s;
    console.log(JSON.stringify(rest, null, 2));
    if (stages_result.length) console.log(`\nLatest stages (${LABEL} run #${s.e2e_no}):\n${stageLines(stages_result)}`);
    return;
  }
  if (cmd === 'update' && a && b) {
    const p = readJson(b);
    return console.log(JSON.stringify(await call('PUT', `/${SUITE}/scenarios/${a}`, { fields: p.fields, reason: p.reason })));
  }
  if (cmd === 'create' && a) {
    const p = readJson(a);
    return console.log(JSON.stringify(await call('POST', `/${SUITE}/scenarios`, { fields: p.fields, reason: p.reason, id: p.id })));
  }
  if (cmd === 'renumber' && a) {
    const p = readJson(a);
    return console.log(JSON.stringify(await call('POST', `/${SUITE}/renumber`, { map: p.map, reason: p.reason })));
  }
  if (cmd === 'import' && a) {
    const r = await call('POST', `/${SUITE}/import`, readJson(a));
    return console.log(`Recorded as ${LABEL} run #${r.e2eNo} (run id ${r.runId})`);
  }
  if (cmd === 'run' && a) {
    const r = await call('GET', `/${SUITE}/runs/${a}`);
    console.log(`${LABEL} run #${r.run.e2e_no} ${r.run.status} (${r.run.scope})`);
    for (const x of r.results) console.log(`\n${x.id} [${x.status}] ${x.title ?? ''}\n${stageLines(x.stages)}${x.error ? `\n  Error: ${x.error.split('\n')[0]}` : ''}`);
    return;
  }
  console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
  process.exitCode = 1;
})().catch((e) => { console.error(`Error: ${e.message}`); process.exitCode = 1; });
