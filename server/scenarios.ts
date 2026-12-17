import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { db, NOT_TRASHED, onOpen } from './db';
import { groupsForExport, joinNames } from './groups';
import { codesOf, storyCriteria } from './story-refs';
import { clip } from './failure-text';
import { trailOf } from './sprints';
import * as project from './project';

// Test scenarios: high-level descriptions of the functionality to test, written from the user stories of the chosen
// group(s) once a sprint's stories are final. Not pre-generated: the tester picks groups and presses Generate. Every
// generated set is kept (the "TS Archive") and can be edited, exported to the team's Test Scenario workbook or deleted.
onOpen(() => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS test_scenario_sets (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, group_ids TEXT NOT NULL DEFAULT '[]', group_names TEXT NOT NULL DEFAULT '',
    project_name TEXT NOT NULL DEFAULT '', project_description TEXT NOT NULL DEFAULT '', doc_date TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '', reviewed_by TEXT NOT NULL DEFAULT '', rows TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  `);
});

const LAYOUT = path.resolve(__dirname, 'templates', 'test-scenario-layout.xlsx');
const PROJECT = () => project.projectName();
const PRIORITIES = ['High', 'Medium', 'Low'];
type Row = Record<string, any>;

export interface Scenario { id: string; title: string; description: string; requirement: string; priority: string; preconditions: string; expected: string }
const FIELDS: (keyof Scenario)[] = ['id', 'title', 'description', 'requirement', 'priority', 'preconditions', 'expected'];
const HEADER = { name: 'name', project_name: 'project_name', project_description: 'project_description', doc_date: 'doc_date', created_by: 'created_by', reviewed_by: 'reviewed_by' } as const;

export class ScenarioError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);
const text = (v: unknown, max = 4000) => String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
const cleanRow = (r: Row): Scenario => Object.fromEntries(FIELDS.map((f) => [f, text(r?.[f])])) as unknown as Scenario;

function setRow(id: number): Row {
  const r = db.prepare('SELECT * FROM test_scenario_sets WHERE id = ?').get(id) as Row | undefined;
  if (!r) throw new ScenarioError('Test scenario not found', 404);
  return r;
}
const full = (r: Row): Row => ({ ...r, group_ids: JSON.parse(r.group_ids), rows: JSON.parse(r.rows) as Scenario[] });

/** The TS Archive: every saved set, newest first. */
export function listScenarioSets() {
  return (db.prepare('SELECT id, name, group_names, source, rows, created_at, updated_at FROM test_scenario_sets ORDER BY id DESC').all() as Row[])
    .map(({ rows, ...r }) => ({ ...r, count: (JSON.parse(rows) as unknown[]).length }));
}
export const getScenarioSet = (id: number) => full(setRow(id));

/** Save edits: header fields and/or the whole row list (rows left out are deleted lines). */
export function saveScenarioSet(id: number, body: Row) {
  const r = setRow(id);
  const next: Row = { ...r };
  for (const k of Object.keys(HEADER) as (keyof typeof HEADER)[]) if (body?.[k] !== undefined) next[k] = text(body[k], 300);
  if (!next.name) throw new ScenarioError('A name is required');
  if (Array.isArray(body?.rows)) next.rows = JSON.stringify((body.rows as Row[]).map(cleanRow).filter((s) => FIELDS.some((f) => s[f])));
  db.prepare(`UPDATE test_scenario_sets SET name=?, project_name=?, project_description=?, doc_date=?, created_by=?, reviewed_by=?, rows=?, updated_at=? WHERE id=?`)
    .run(next.name, next.project_name, next.project_description, next.doc_date, next.created_by, next.reviewed_by, next.rows, now(), id);
  return getScenarioSet(id);
}

export function deleteScenarioSet(id: number) {
  setRow(id);
  db.prepare('DELETE FROM test_scenario_sets WHERE id = ?').run(id);
  return { ok: true };
}

// ---- generation ----

// code = the story's Jira key (PROJ-40); requirement = its BRD code(s) (SL-004), what the scenario rows show, or the Jira key
// when the story has no BRD code yet.
interface StoryInput { code: string; requirement: string; title: string; story: string; criteria: { n: number; text: string }[]; inScope: string; outScope: string; notes: string; cases: Row[] }

const sprintNo = (name: string) => /\bsprint\s*(\d+)\b/i.exec(name)?.[1] ?? null;

/** The user stories behind the chosen groups, with the story write-up when there is one. A case counts only for its first
 *  Requirement ID (its own story); later codes are cross-references (e.g. "TR-013/AC5, IR-001") and do not pull that
 *  story in. When every chosen group is a sprint ("Sprint 2"), a story whose sprint trail does not include one of those
 *  sprints is left out (e.g. a Sprint 1 story cited by a Sprint 2 case); a story with no sprint yet is kept. */
function storiesOf(groupIds: number[], groupNames: string[]): { stories: StoryInput[]; skipped: string[] } {
  const cases = db.prepare(`
    SELECT id, module, feature, name, priority, preconditions, requirement_ids FROM test_cases
    WHERE ${NOT_TRASHED('id')} AND id IN (SELECT test_case_id FROM case_group_members WHERE group_id IN (${groupIds.map(() => '?').join(', ')}))
    ORDER BY CAST(SUBSTR(id, 4) AS INTEGER)`).all(...groupIds) as Row[];
  const byCode = new Map<string, Row[]>();
  for (const c of cases) { const code = codesOf(c.requirement_ids)[0] ?? ''; byCode.set(code, [...(byCode.get(code) ?? []), c]); }

  const sprints = groupNames.map(sprintNo);
  const skipped: string[] = [];
  if (sprints.every(Boolean)) {
    for (const code of [...byCode.keys()].filter(Boolean)) {
      const trail = trailOf(db.prepare('SELECT sprints FROM user_stories WHERE code = ?').get(code) as Row | undefined);
      if (!trail.length || trail.some((e) => sprints.includes(sprintNo(e.sprint)))) continue;
      skipped.push(`${code} (${trail.map((e) => e.sprint.replace(/^[A-Z][A-Z0-9]*\s+(?=Sprint\b)/i, '')).join(', ')})`);
      byCode.delete(code);
    }
  }
  const stories = [...byCode.keys()].sort((a, b) => (a ? b ? a.localeCompare(b, undefined, { numeric: true }) : -1 : 1)).map((code) => {
    const s = db.prepare('SELECT * FROM user_stories WHERE code = ?').get(code) as Row | undefined;
    const title = (db.prepare('SELECT title FROM story_titles WHERE code = ?').get(code) as Row | undefined)?.title ?? '';
    return {
      code, requirement: String(s?.brd_code ?? '').trim() || code, title, story: s?.story ?? '', criteria: storyCriteria(code).map((a) => ({ n: a.n, text: a.text })),
      inScope: s?.in_scope ?? '', outScope: s?.out_scope ?? '', notes: s?.notes ?? '', cases: byCode.get(code)!,
    };
  });
  return { stories, skipped };
}

const NO_CODE = 'NONE'; // the prompt's code for the cases with no requirement ID

const SYSTEM = () => `You are a senior QA analyst writing TEST SCENARIOS for ${project.appLabel()}.
A test scenario is a HIGH-LEVEL description of a functionality or feature to be tested - not a step-by-step test case.
You get one or more user stories. Answer from the text given only: do not use tools or read files.
From each user story (its acceptance criteria, scope and notes) write the scenarios a tester must cover:
- One scenario per distinct functionality / acceptance criterion, plus the important negative or validation paths. Usually 3-10 per story.
- Respect the story's out-of-scope list: never write scenarios for it.
- The existing test case titles show what the feature does; use them as context, do not copy them one-to-one.
- "title": short, Title Case, like "Valid Login with Correct Credentials".
- "description": one sentence starting with "Verify that ...".
- "priority": High | Medium | Low (High = core flow or data integrity, Low = cosmetic).
- "preconditions": short, items separated by "; ".
- "expected": the observable outcome, one or two short clauses separated by "; ".
Plain language, no selectors or tool names.
Reply with ONE JSON object and nothing else, with every story in the order given, "code" exactly as given:
{ "stories": [ { "code": "", "scenarios": [ { "title": "", "description": "", "priority": "", "preconditions": "", "expected": "" } ] } ] }`;

function storyFacts(s: StoryInput) {
  const caseLines = s.cases.slice(0, 60).map((c) => `- ${c.module} > ${c.feature}: ${c.name} (${c.priority || '-'})`);
  return [
    s.code ? `User story ${s.code}${s.title ? ` - ${s.title}` : ''}${s.requirement !== s.code ? ` (BRD ${s.requirement})` : ''}` : `Code ${NO_CODE}: test cases with no requirement ID`,
    s.story && `Story:\n${clip(s.story, 2000)}`,
    s.criteria.length ? `Acceptance criteria:\n${s.criteria.map((a) => `AC${a.n}: ${clip(a.text, 600)}`).join('\n')}` : 'No acceptance criteria written yet: infer the functionality from the test cases below.',
    s.inScope && `In scope:\n${clip(s.inScope, 1000)}`,
    s.outScope && `Out of scope:\n${clip(s.outScope, 1000)}`,
    s.notes && `Notes:\n${clip(s.notes, 1000)}`,
    `Existing test cases (${s.cases.length}):\n${caseLines.join('\n')}`,
  ].filter(Boolean).join('\n\n');
}

/** Claude's reply: the first JSON object in the text (it may be wrapped in a ```json fence), per story code. */
function parseWording(raw: string): Map<string, Row[]> | null {
  const t = String(raw ?? '');
  const start = t.indexOf('{'), end = t.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let j: Row;
  try { j = JSON.parse(t.slice(start, end + 1)); } catch { return null; }
  if (!Array.isArray(j?.stories)) return null;
  const out = new Map<string, Row[]>();
  for (const s of j.stories) {
    const code = String(s?.code ?? '').trim().toUpperCase();
    if (code && Array.isArray(s.scenarios)) out.set(code === NO_CODE ? '' : code, s.scenarios);
  }
  return out;
}

const toScenarios = (s: StoryInput, list: Row[]): Omit<Scenario, 'id'>[] => list.map((x: Row) => ({
  title: text(x?.title, 300), description: text(x?.description), requirement: s.requirement,
  priority: PRIORITIES.find((p) => p.toLowerCase() === String(x?.priority ?? '').trim().toLowerCase()) ?? 'Medium',
  preconditions: text(x?.preconditions), expected: text(x?.expected),
})).filter((x) => x.title || x.description);

/** The prompt for the background Claude Code run (done by the dashboard through the AI Terminal). */
export function scenarioPrompt(body: Row) {
  const { stories } = chosenStories(body);
  const text = [
    `Write the test scenarios for these ${stories.length} user stor${stories.length === 1 ? 'y' : 'ies'}.`,
    ...stories.map((s) => `=== ${s.code || NO_CODE} ===\n${storyFacts(s)}`),
  ].join('\n\n');
  return { system: SYSTEM(), text, stories: stories.map((s) => s.code || NO_CODE) };
}

function chosenStories(body: Row) {
  const groupIds = (Array.isArray(body?.groupIds) ? body.groupIds : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0);
  if (!groupIds.length) throw new ScenarioError('Pick at least one group');
  const groups = groupsForExport(groupIds);
  const { stories, skipped } = storiesOf(groupIds, groups.map((g) => g.name));
  if (!stories.length) throw new ScenarioError(skipped.length ? `The stories of the chosen group(s) belong to other sprints: ${skipped.join(', ')}` : 'The chosen group(s) have no test cases');
  return { groupIds, groups, stories, skipped };
}

/** Without an AI key: a starting draft, one scenario per acceptance criterion, else one per feature of the linked cases. */
function draftScenarios(s: StoryInput): Omit<Scenario, 'id'>[] {
  const top = (cs: Row[]) => PRIORITIES.find((p) => cs.some((c) => String(c.priority).toLowerCase() === p.toLowerCase())) ?? 'Medium';
  const pre = (cs: Row[]) => clip(cs.find((c) => String(c.preconditions ?? '').trim())?.preconditions, 300).replace(/\s*\n\s*/g, '; ');
  if (s.criteria.length) {
    return s.criteria.map((a) => ({
      title: clip(a.text.split(/[.\n]/)[0], 80), description: `Verify that ${a.text.charAt(0).toLowerCase()}${a.text.slice(1)}`.replace(/\.?$/, '.'),
      requirement: s.requirement, priority: top(s.cases), preconditions: pre(s.cases), expected: a.text,
    }));
  }
  const byFeature = new Map<string, Row[]>();
  for (const c of s.cases) { const k = `${c.module} > ${c.feature}`; byFeature.set(k, [...(byFeature.get(k) ?? []), c]); }
  return [...byFeature.entries()].map(([k, cs]) => ({
    title: String(cs[0].feature || cs[0].module), description: `Verify that the ${k} functionality works as described in ${s.code || 'its test cases'}.`,
    requirement: s.requirement, priority: top(cs), preconditions: pre(cs), expected: `${cs[0].feature || cs[0].module} behaves as specified (${cs.length} test case${cs.length === 1 ? '' : 's'}).`,
  }));
}

/** Generate scenarios for the stories of the chosen groups and keep them in the archive.
 *  body.wording: Claude Code's reply to scenarioPrompt(); empty = the plain draft (one scenario per acceptance criterion).
 *  A story Claude left out gets the draft lines. */
export async function generateScenarioSet(body: Row) {
  const { groupIds, groups, stories, skipped } = chosenStories(body);
  const raw = String(body?.wording ?? '').trim();
  const wording = raw ? parseWording(raw) : null;
  if (raw && !wording) throw new ScenarioError("Claude's answer could not be read as test scenarios. Try again.", 502);

  const drafted: string[] = [];
  const out = stories.flatMap((s) => {
    const fromClaude = wording?.get(s.code.toUpperCase());
    if (fromClaude?.length) { const r = toScenarios(s, fromClaude); if (r.length) return r; }
    if (wording) drafted.push(s.code || 'no requirement ID');
    return draftScenarios(s);
  });
  const rows: Scenario[] = out.map((s, i) => ({ id: `TS-${String(i + 1).padStart(3, '0')}`, ...s }));
  const source = (wording ? 'Claude Code' : 'Draft (from the acceptance criteria)')
    + (drafted.length ? `; draft lines for ${drafted.join(', ')} (not in Claude's answer)` : '');

  const groupNames = joinNames(groups.map((g) => g.name));
  const name = text(body?.name, 200).replace(/\.xlsx$/i, '') || `${groupNames} Test Scenario ${today()}`;
  const at = now();
  const r = db.prepare(`INSERT INTO test_scenario_sets (name, group_ids, group_names, project_name, project_description, doc_date, created_by, reviewed_by, rows, source, created_at, updated_at)
    VALUES (?, ?, ?, ?, '', ?, ?, '', ?, ?, ?, ?)`)
    .run(name, JSON.stringify(groupIds), groupNames, PROJECT(), today(), text(body?.createdBy, 100), JSON.stringify(rows),
      source + (skipped.length ? `; other sprints left out: ${skipped.join(', ')}` : ''), at, at);
  return getScenarioSet(Number(r.lastInsertRowid));
}

// ---- export (team's Test Scenario workbook) ----

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const cell = (ref: string, style: string, v: string) =>
  v ? `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>` : `<c r="${ref}" s="${style}"/>`;
// Styles of the template's guide rows (11-13, removed from the layout): bordered, wrapped, top-aligned; D is centred.
const DATA_STYLE: Record<string, string> = { A: '11', B: '11', C: '11', D: '12', E: '11', F: '11', G: '11' };

/** Put a value in a cell of an existing template row, keeping the cell's style. */
function setCell(xml: string, ref: string, v: string) {
  return xml.replace(new RegExp(`<c r="${ref}"( s="\\d+")?(?: t="\\w+")?\\s*(?:/>|>[\\s\\S]*?</c>)`), (_m, s = '') =>
    v ? `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>` : `<c r="${ref}"${s}/>`);
}

export async function buildScenarioWorkbook(id: number): Promise<{ buffer: Buffer; fileName: string }> {
  const set = getScenarioSet(id);
  const zip = await JSZip.loadAsync(fs.readFileSync(LAYOUT));
  const sheetPath = 'xl/worksheets/sheet1.xml'; // "Test Scenarios"
  let xml = await zip.file(sheetPath)!.async('string');

  const project = set.project_name || PROJECT();
  xml = setCell(xml, 'A1', `${project.toUpperCase()} TEST SCENARIO`);
  xml = setCell(xml, 'A3', project);
  xml = setCell(xml, 'A5', set.project_description);
  xml = setCell(xml, 'A7', set.doc_date);
  xml = setCell(xml, 'C7', set.created_by);
  xml = setCell(xml, 'F7', set.reviewed_by);

  const data = set.rows.map((s: Scenario, i: number) => {
    const n = i + 11;
    const v = [s.id, s.title, s.description, s.requirement, s.priority, s.preconditions, s.expected];
    return `<row r="${n}">${Object.keys(DATA_STYLE).map((c, j) => cell(`${c}${n}`, DATA_STYLE[c], v[j])).join('')}</row>`;
  });
  const last = 10 + data.length;
  // Keep rows 1-10 (title, header block, column headings), then the scenarios, then the layout's empty rows below them.
  xml = xml.replace(/<sheetData>([\s\S]*)<\/sheetData>/, (_m, inner: string) => {
    const rows = [...inner.matchAll(/<row r="(\d+)"[^>]*?(?:\/>|>[\s\S]*?<\/row>)/g)];
    const head = rows.filter((m) => Number(m[1]) <= 10).map((m) => m[0]);
    const tail = rows.filter((m) => Number(m[1]) > last).map((m) => m[0]);
    return `<sheetData>${head.join('')}${data.join('')}${tail.join('')}</sheetData>`;
  });
  xml = xml.replace(/<dimension ref="[^"]*"/, `<dimension ref="A1:G${Math.max(last, 1000)}"`);
  zip.file(sheetPath, xml);

  const clean = set.name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '') || `Test Scenario ${today()}`;
  return { buffer: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }), fileName: `${clean}.xlsx` };
}
