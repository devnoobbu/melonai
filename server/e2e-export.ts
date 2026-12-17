import fs from 'node:fs';
import JSZip from 'jszip';
import { e2e } from './e2e';
import type { Suite } from './suite';
import { describeFailure } from './failure-text';
import { exportSettings } from './export-settings';
import { LAYOUT, MIN_ROWS, esc, rowXml, sheetPathOf, stylesOf, writeSummary } from './export';
import * as project from './project';

// E2E / Sanity tab → Export: the suite's scenarios as a test case document, in the team's Test Case workbook layout (same
// look, Test Summary counts and dropdowns). Every stage of a scenario is one test case row (E2E-004-01, E2E-004-02, ...) written from
// the scenario's "Stage test cases", with that stage's result in the scenario's latest E2E run. A scenario without stage
// test cases gets one row for the whole journey.
type Row = Record<string, any>;

const ENVIRONMENT = 'Environment: Non-production\nPlatform: Web Browser';
const HEADERS: Record<string, string> = {
  A: 'Test Case ID', B: 'Module', C: 'Scenario', D: 'Test Case name', E: 'Description', F: 'Pre-conditions',
  G: 'Environment Details / Platform / App Version', H: 'Test Data', I: 'Test Steps', J: 'Expected Result',
  K: 'Actual Result', L: 'Status ', M: 'Defect ID (s)', N: 'Executed By', O: 'Execution Date', P: 'Requirements ID (s)',
  Q: 'Priority', R: 'Notes/Comments',
};

export interface StageCase { name: string; preconditions: string; testData: string; steps: string; expected: string }

const SECTIONS: Array<[keyof StageCase, RegExp]> = [
  ['preconditions', /^pre-?conditions?\s*:/i], ['testData', /^test data\s*:/i], ['steps', /^(test )?steps\s*:/i], ['expected', /^expected( result)?\s*:/i],
];

/** "### Verify ..." blocks with Pre-conditions: / Test data: / Steps: / Expected: sections, in stage order. */
export function parseStageCases(text: string): StageCase[] {
  const out: StageCase[] = [];
  let cur: StageCase | null = null;
  let key: keyof StageCase | null = null;
  for (const line of String(text ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const head = line.match(/^#{2,3}\s+(.*)$/);
    if (head) { cur = { name: head[1].trim(), preconditions: '', testData: '', steps: '', expected: '' }; out.push(cur); key = null; continue; }
    if (!cur) continue;
    const sec = SECTIONS.find(([, re]) => re.test(line.trim()));
    if (sec) { key = sec[0]; const rest = line.trim().replace(sec[1], '').trim(); if (rest) cur[key] = rest; continue; }
    if (key) cur[key] = cur[key] ? `${cur[key]}\n${line}` : line;
  }
  for (const c of out) for (const k of Object.keys(c) as Array<keyof StageCase>) c[k] = c[k].trim();
  return out;
}

const oneLine = (s: unknown) => String(s ?? '').split('\n').map((l) => l.trim()).filter(Boolean).join(' · ');
const KEY = /\b(?:[A-Z][A-Z0-9]+-\d+|DEV(?:-[A-Z]+)+)\b/g;
const statusOf = (s: string) => s === 'Passed' ? 'Passed' : s === 'Failed' || s === 'Known bug' ? 'Failed' : s === 'Blocked' || s === 'Skipped' ? 'Blocked' : null;

/** One test case row for stage n of a scenario, with that stage's result in the latest run. */
function stageRow(label: string, s: Row, c: StageCase, n: number, prev: StageCase | undefined, footprint: boolean, executedBy: string): Record<string, string> {
  const v: Record<string, string> = {
    A: `${s.id}-${String(n).padStart(2, '0')}`, B: s.area, C: `${s.id} ${s.title}`, D: c.name,
    E: c.name.replace(/^Verify\b/, 'Validate that').replace(/^Validate that that\b/, 'Validate that'),
    F: c.preconditions || (prev ? `${s.id}-${String(n - 1).padStart(2, '0')} passed (${prev.name.replace(/^Verify\s+/i, '')})` : s.preconditions),
    G: ENVIRONMENT, H: c.testData, I: c.steps, J: c.expected, L: 'Not Started', P: s.stories, Q: s.priority,
  };
  const notes: string[] = [];
  const st: Row | undefined = s.run_id ? (s.stages_result ?? []).find((x: Row) => Number(x.seq) === n) : undefined;
  const status = st ? statusOf(st.status) : null;
  if (st && status) {
    const checks: Row[] = st.checks ?? [];
    const bad = checks.filter((x) => x.status !== 'Passed');
    if (status === 'Passed') v.K = `As expected: ${c.expected}`.trim();
    else if (status === 'Blocked') v.K = `Not executed: ${oneLine(st.detail).replace(/^Not run:\s*/i, '') || 'the stage could not be performed.'}`;
    else v.K = bad.length
      ? bad.map((x) => `${x.name}: ${x.status === 'Known bug' ? `known bug ${x.knownIssue ?? ''}`.trim() : 'failed'}${x.detail ? ` - ${oneLine(x.detail)}` : ''}`).join('\n')
      : oneLine(st.detail) || describeFailure(s.last_error).actual;
    const hit = [st.known_issue, ...checks.filter((x) => x.status === 'Known bug').map((x) => x.knownIssue)].join(' ');
    v.M = [...new Set(hit.match(KEY) ?? [])].join(', ');
    if (status === 'Passed' && st.detail) notes.push(`Data of this run: ${oneLine(st.detail)}`);
    v.L = status;
    v.N = executedBy || (footprint ? 'Automated (Playwright)' : '');
    v.O = String(s.run_at ?? '').slice(0, 10);
    if (footprint) notes.push(`${label} run #${s.e2e_no}, stage ${n}`);
  }
  v.R = notes.join('\n');
  return v;
}

/** A scenario without stage test cases: one row for the whole journey. */
function scenarioRow(s: Row, footprint: boolean, executedBy: string): Record<string, string> {
  const v: Record<string, string> = {
    A: s.id, B: s.area, C: `${s.id} ${s.title}`, D: s.title, E: s.objective, F: s.preconditions, G: ENVIRONMENT,
    H: s.test_data, I: s.stages, J: s.expected, L: 'Not Started', P: s.stories, Q: s.priority,
  };
  const status = statusOf(String(s.last_status ?? ''));
  if (status) {
    const stages: Row[] = s.stages_result ?? [];
    v.K = stages.length ? stages.map((st) => `${st.seq}. ${st.name}: ${st.status}${st.known_issue ? ` (${st.known_issue})` : ''}`).join('\n')
      : status === 'Failed' ? describeFailure(s.last_error).actual : status === 'Passed' ? `As expected: ${s.expected}` : 'Not executed: the scenario could not be performed.';
    v.L = status;
    v.N = executedBy || (footprint ? 'Automated (Playwright)' : '');
    v.O = String(s.run_at ?? '').slice(0, 10);
  }
  return v;
}

function fileName(name: string, label: string) {
  const clean = (x: string) => x.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '');
  const typed = clean(name.replace(/\.xlsx$/i, ''));
  return `${typed || `${project.projectName()} ${label} Test Cases ${new Date().toISOString().slice(0, 10)}`}.xlsx`;
}

/** The suite's test case document: every scenario (or only ids), one row per stage, with the latest run. */
export async function buildE2eWorkbook(opts: { ids?: string[]; name?: string } = {}, suite: Suite = e2e): Promise<{ buffer: Buffer; fileName: string; scenarios: number; cases: number }> {
  const { label } = suite.cfg;
  const SHEET = `${label} Test Case`;
  const want = new Set((opts.ids ?? []).map((x) => x.trim().toUpperCase()).filter(Boolean));
  const scenarios = suite.overview().scenarios.filter((s: Row) => !want.size || want.has(s.id));
  const { automationFootprint, executedBy } = exportSettings();
  const values: Array<Record<string, string>> = scenarios.flatMap((s: Row) => {
    const cases = parseStageCases(s.stage_cases);
    return cases.length ? cases.map((c, i) => stageRow(label, s, c, i + 1, cases[i - 1], automationFootprint, executedBy)) : [scenarioRow(s, automationFootprint, executedBy)];
  });

  const zip = await JSZip.loadAsync(fs.readFileSync(LAYOUT));
  const sheetPath = await sheetPathOf(zip, 'Test Case');
  let xml = await zip.file(sheetPath)!.async('string');
  const rows = [...xml.matchAll(/<row r="(\d+)"([^>]*)>[\s\S]*?<\/row>/g)];
  const header = rows.find((m) => m[1] === '1')!;
  const dataTpl = rows.find((m) => m[1] === '2')!;
  const blankTpl = rows[rows.length - 1];
  const dataStyles = stylesOf(dataTpl[0]);
  const blankStyles = stylesOf(blankTpl[0]);

  const out = [rowXml(1, header[2], stylesOf(header[0]), { ...HEADERS, C: `${label} Scenario` })];
  values.forEach((v, i) => out.push(rowXml(i + 2, dataTpl[2], dataStyles, v)));
  const last = values.length + 1;
  for (let n = last + 1; n <= Math.max(MIN_ROWS, last); n++) out.push(rowXml(n, blankTpl[2], blankStyles));
  xml = xml
    .replace(/<sheetData>[\s\S]*<\/sheetData>/, `<sheetData>${out.join('')}</sheetData>`)
    .replace(/<dimension ref="[^"]*"/, `<dimension ref="A1:AA${Math.max(MIN_ROWS, last)}"`)
    .replace(/sqref="([A-Z]+)2:([A-Z]+)\d+"/g, `sqref="$12:$2${Math.max(last, 2)}"`);
  zip.file(sheetPath, xml);
  await writeSummary(zip, [...new Set(values.map((v) => String(v.B ?? '')).filter((a) => a.trim()))]);

  // The test case sheet gets its own name; the Test Summary formulas and title follow.
  const summaryPath = await sheetPathOf(zip, 'Test Summary');
  const summary = (await zip.file(summaryPath)!.async('string'))
    .replace(/'Test Case'!/g, `'${SHEET}'!`)
    .replace('<t>TEST CASE</t>', `<t>${esc(`${label.toUpperCase()} TEST CASES`)}</t>`);
  zip.file(summaryPath, summary);
  for (const part of ['xl/workbook.xml', 'docProps/app.xml']) {
    const f = zip.file(part);
    if (f) zip.file(part, (await f.async('string')).replace(/name="Test Case"/, `name="${SHEET}"`).replace('<vt:lpstr>Test Case</vt:lpstr>', `<vt:lpstr>${SHEET}</vt:lpstr>`));
  }
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return { buffer, fileName: fileName(opts.name ?? '', label), scenarios: scenarios.length, cases: values.length };
}
