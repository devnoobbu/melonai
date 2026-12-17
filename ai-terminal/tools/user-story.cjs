#!/usr/bin/env node
/**
 * Read or write the tester's user stories in the QA dashboard (User stories tab). Reference material: open a story only
 * when the user asks about it (alignment / scope checks, writing test cases from it).
 *
 * There is one story per Jira ticket, keyed by the ticket (PROJ-40). An older code of a story (SL-007) works everywhere too.
 *
 *   node ai-terminal/tools/user-story.cjs list                    every story with BRD code, title, status, case counts, AC coverage
 *   node ai-terminal/tools/user-story.cjs show PROJ-40             story, acceptance criteria with their linked cases, gaps, linked cases
 *   node ai-terminal/tools/user-story.cjs show PROJ-40 --full      ...plus the full text of every linked test case (for alignment checks)
 *   node ai-terminal/tools/user-story.cjs history PROJ-40          every change to the story (old -> new, reason)
 *   node ai-terminal/tools/user-story.cjs update PROJ-40 <patch.json>
 *   node ai-terminal/tools/user-story.cjs create PROJ-173 <patch.json>
 *   node ai-terminal/tools/user-story.cjs rename SL-007 PROJ-40 "reason"   move a story to a new key; the old code stays as an alias
 *   node ai-terminal/tools/user-story.cjs sprints [--sync]       sprint calendar and each story's sprint trail (--sync: read the Jira board now)
 *
 * patch.json: { "reason": "why", "fields": { "title": "...", "story": "As a ... I want ... so that ...",
 *   "criteria": [{ "n": 1, "text": "kept / reworded AC1" }, { "text": "a new criterion" }],
 *   "in_scope": "...", "out_scope": "...", "notes": "...", "source": "...", "status": "Draft|Confirmed|Changed|Dropped",
 *   "jira_key": "PROJ-42" (the story's Jira issue; "" = not linked), "brd_code": "SL-004" (the code in the ticket's title; several
 *   tickets can share one), "aliases": "SL-007" (older codes that test cases may still use),
 *   "sprints": [{ "sprint": "Sprint 1" }, { "sprint": "Sprint 2", "carried": true }] } }
 * "criteria" replaces the whole list: keep each existing criterion with its "n", leave "n" out for new ones; a criterion
 * left out is removed (its number is never reused). "sprints" replaces the sprint trail (oldest first; carried = moved
 * into that sprint unfinished). New board sprints are added to the trail by the sync. Every change is kept in the story history.
 *
 * Test cases link to a story through Requirement IDs: "PROJ-40" (whole story) or "PROJ-40/AC3" / "PROJ-40/AC3, AC4" (criteria).
 * Older codes keep working: "SL-007/AC3" is the same link.
 *
 * Tickets that continue a story's AC numbers: a new Jira ticket normally has its own criteria (AC1, AC2...). Only when criteria
 * of an existing story moved to it, use "parent_code": e.g. PROJ-212 { "fields": { "parent_code": "PROJ-28", ... } }. Its criteria
 * then continue PROJ-28's numbers ("PROJ-212/AC12" and "TR-003/AC12" are the same link). Giving "n" of a criterion that PROJ-28 (or
 * another of its tickets) holds moves that criterion to this row.
 */
const fs = require('node:fs');

const BASE = `http://127.0.0.1:${process.env.DASHBOARD_PORT || 3001}/api`;
// The Melon QA project to work on: set by the AI Terminal for each chat (or MELON_PROJECT=<slug> by hand).
const PROJECT = process.env.MELON_PROJECT || '';
const [cmd, code, arg] = process.argv.slice(2);

async function call(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { 'content-type': 'application/json', 'x-melon-project': PROJECT }, body: body && JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `${res.status} ${res.statusText}`);
  return json;
}
const indent = (s) => String(s || '').trim().replace(/\n/g, '\n    ');
const trail = (t) => (t || []).map((e) => e.sprint + (e.carried ? (e.from ? ` (carried over from ${e.from})` : ' (carried over)') : '')).join(' -> ') || 'no sprint';
const block = (label, s) => s && s.trim() && console.log(`\n${label}:\n    ${indent(s)}`);

async function show(full) {
  const s = await call('GET', `/user-stories/${encodeURIComponent(code)}`);
  console.log(`# ${s.code}${s.brd_code ? ` [${s.brd_code}]` : ''}${s.parentCode ? ` (continues the AC numbers of ${s.parentCode})` : ''}${s.title ? ` - ${s.title}` : ''}`);
  if (s.aliases) console.log(`Older code: ${s.aliases}`);
  if (s.tickets && s.tickets.length) console.log(`Tickets continuing these AC numbers: ${s.tickets.map((t) => `${t.code}${t.title ? ` (${t.title})` : ''}`).join(', ')}`);
  console.log(s.written ? `Status: ${s.status} | Jira: ${s.jira_key || 'not linked'} | last edited ${s.updatedAt} | Sprints: ${trail(s.sprints)}` : 'Not written yet: only test cases use this code.');
  block('Story', s.story);
  if (s.criteria.length) {
    console.log('\nAcceptance criteria:');
    for (const a of s.criteria) {
      const when = [a.addedSprint && `added in ${a.addedSprint}`, a.changedSprint && `reworded in ${a.changedSprint}`].filter(Boolean).join(', ');
      console.log(`  AC${a.n}${when ? ` (${when})` : ''}: ${indent(a.text)}`);
      console.log(`    cases: ${a.cases.length ? a.cases.map((c) => `${c.id} (${(c.status === 'Not Run' ? '' : c.status) || 'not executed'}${c.stale ? ', written before AC was reworded' : ''})`).join(', ') : 'NONE'}`);
    }
  }
  block('In scope', s.in_scope);
  block('Out of scope', s.out_scope);
  block('Notes / open questions', s.notes);
  block('Source', s.source);
  if (s.uncovered.length) console.log(`\nCriteria without a test case: ${s.uncovered.map((n) => 'AC' + n).join(', ')}`);
  console.log(`\nLinked test cases (${s.cases.length}):`);
  for (const c of s.cases) {
    const acs = c.acs.length ? ` [${c.acs.map((n) => 'AC' + n).join(', ')}]` : ' [whole story, no AC]';
    const bad = c.unknownAcs.length ? ` (points at missing ${c.unknownAcs.map((n) => 'AC' + n).join(', ')})` : '';
    console.log(`  ${c.id} ${c.name} - ${(c.status === 'Not Run' ? '' : c.status) || 'not executed'}${acs}${bad}`);
  }
  if (!full) return;
  for (const c of s.cases) {
    const t = await call('GET', `/test-cases/${c.id}`);
    console.log(`\n---- ${t.id} ${t.name} (${t.module}${t.feature ? ' / ' + t.feature : ''}) | Requirement IDs: ${t.requirement_ids}`);
    for (const [k, label] of [['description', 'Description'], ['preconditions', 'Pre-conditions'], ['test_data', 'Test data'], ['steps', 'Steps'], ['expected', 'Expected']]) block(label, t[k]);
  }
}

(async () => {
  if (cmd === 'list') {
    const { stories } = await call('GET', '/user-stories');
    if (!stories.length) return console.log('No user stories yet.');
    for (const s of stories) {
      const cov = s.acTotal ? ` | AC with cases ${s.acCovered}/${s.acTotal}` : '';
      console.log(`${s.code}${s.brdCode ? ` [${s.brdCode}]` : ''}${s.aliases ? ` (older code ${s.aliases})` : ''}${s.parentCode ? ` (continues ${s.parentCode})` : ''}${s.title ? ` - ${s.title}` : ''} | ${s.written ? `${s.status} | ${trail(s.sprints)}` : 'not written'} | ${s.total} cases (${s.passed} passed, ${s.failed} failed, ${s.blocked} blocked, ${s.notRun} not executed)${cov}`);
    }
    return;
  }
  if (cmd === 'show' && code) return show(arg === '--full');
  if (cmd === 'sprints') {
    if (code === '--sync') {
      const r = await call('POST', '/user-stories/sprints/sync?force=1');
      console.log(`Synced with ${r.board} at ${r.syncedAt}${r.changed.length ? `; moved: ${r.changed.join(', ')}` : '; no story moved'}\n`);
    }
    const { stories, sprints } = await call('GET', '/user-stories');
    console.log('Sprint calendar:');
    for (const s of sprints) console.log(`  ${s.name} [${s.state}] ${s.startDate.slice(0, 10)} -> ${s.endDate.slice(0, 10)}`);
    if (!sprints.length) console.log('  none yet (run: sprints --sync)');
    console.log('\nStories:');
    for (const s of stories.filter((x) => x.written)) console.log(`  ${s.code}: ${trail(s.sprints)}`);
    return;
  }
  if (cmd === 'history' && code) {
    const s = await call('GET', `/user-stories/${encodeURIComponent(code)}`);
    for (const h of s.history) console.log(`${h.at}${h.sprint ? ` [${h.sprint}]` : ''} ${h.field}: ${JSON.stringify(h.old_value)} -> ${JSON.stringify(h.new_value)}${h.reason ? ` (${h.reason})` : ''}`);
    return;
  }
  if (cmd === 'rename' && code && arg) {
    return console.log(JSON.stringify(await call('POST', `/user-stories/${encodeURIComponent(code)}/rename`, { to: arg, reason: process.argv[5] || '' })));
  }
  if ((cmd === 'update' || cmd === 'create') && code && arg) {
    const p = JSON.parse(fs.readFileSync(arg, 'utf8'));
    return console.log(JSON.stringify(await call('PUT', `/user-stories/${encodeURIComponent(code)}`, { fields: p.fields, reason: p.reason, create: cmd === 'create' })));
  }
  console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
  process.exitCode = 1;
})().catch((e) => { console.error(`Error: ${e.message}`); process.exitCode = 1; });
