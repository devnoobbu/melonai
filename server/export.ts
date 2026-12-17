import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { db, NOT_TRASHED, LATEST_RUN } from './db';
import { describeFailure } from './failure-text';
import { groupsForExport, joinNames } from './groups';
import { exportSettings, ExportSettings } from './export-settings';
import { ticketRows } from './test-report';
import * as project from './project';

// Only the look of the team's workbook (styles, column widths, Test Summary sheet, dropdowns). Its old rows are thrown
// away: every test case row is written from the dashboard, which is the source of truth.
export const LAYOUT = path.resolve(__dirname, 'templates', 'test-case-layout.xlsx');
type Row = Record<string, any>;

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const COLS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z', 'AA'];
export const MIN_ROWS = 1000; // the layout keeps empty styled rows below the data, like the original sheet

/** Style index (s="..") of each column in a template row, so new rows look like the original ones. */
export const stylesOf = (rowXml: string) =>
  new Map([...rowXml.matchAll(/<c r="([A-Z]+)\d+"[^>]*?\ss="(\d+)"/g)].map((m) => [m[1], m[2]]));

export function rowXml(n: number, attrs: string, styles: Map<string, string>, values: Record<string, string> = {}) {
  const cells = COLS.map((c) => {
    const s = styles.has(c) ? ` s="${styles.get(c)}"` : '';
    const v = values[c];
    return v ? `<c r="${c}${n}"${s} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>` : `<c r="${c}${n}"${s}/>`;
  });
  return `<row r="${n}"${attrs}>${cells.join('')}</row>`;
}

/**
 * Sheet columns A..R for one test case, from the dashboard, with its latest result filled in. Without the automation
 * footprint (Settings → Export results) Notes/Comments hold only the tester's comment (or the blocked reason), and
 * Executed By is the name set there, so the sheet reads like a manual execution.
 */
function caseValues(t: Row, r: Row | undefined, opts: ExportSettings): Record<string, string> {
  const footprint = opts.automationFootprint;
  const v: Record<string, string> = {
    A: t.id, B: t.module, C: t.feature, D: t.name, E: t.description, F: t.preconditions, G: t.environment, H: t.test_data,
    I: t.steps, J: t.expected, L: 'Not Started', M: t.defect_ids, P: t.requirement_ids, Q: t.priority, R: footprint ? t.notes : '',
  };
  const status = !r ? null : r.status === 'Passed' ? 'Passed' : r.status === 'Failed' ? 'Failed' : r.status === 'Blocked' || r.status === 'Skipped' ? 'Blocked' : null;
  if (!status) return v; // never run, Not Run or Queued

  const notes: string[] = [];
  if (status === 'Passed') v.K = `As expected: ${t.expected ?? ''}`.trim();
  else if (status === 'Failed') v.K = r!.auto_status === 'Failed' ? describeFailure(r!.error).actual : 'The result did not meet the expected result.';
  else {
    v.K = 'Not executed: the test case could not be performed.';
    const reason = String(r!.error ?? '').trim();
    if (!r!.overridden && (footprint || !r!.comment)) notes.push(footprint ? `Blocked: ${reason || 'no reason recorded'}` : reason);
  }
  if (r!.comment) notes.push(r!.comment); // the tester's comment, or the reason it is blocked
  if (footprint) notes.push(r!.run_id ? `Automated run #${r!.run_id}` : 'Status set by hand (no automated run)');
  v.L = status;
  v.N = opts.executedBy || (footprint ? 'Automated (Playwright)' : '');
  v.O = String(r!.started_at ?? '').slice(0, 10);
  v.R = [v.R, ...notes].filter(Boolean).join('\n');
  return v;
}

/** A safe file name: what the user typed (".xlsx" added when missing), else "<groups> Test Case", else the dated default. */
function exportFileName(name: string, groupNames: string[]) {
  const clean = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '');
  const typed = clean(name.replace(/\.xlsx$/i, ''));
  if (typed) return `${typed}.xlsx`;
  const groups = clean(joinNames(groupNames));
  const date = new Date().toISOString().slice(0, 10);
  return groups ? `${groups} Test Case ${date}.xlsx` : `${project.projectName()} Test Cases - Results ${date}.xlsx`;
}

/** Path of a sheet's XML part in the workbook, e.g. "Test Case" -> "xl/worksheets/sheet2.xml". */
export async function sheetPathOf(zip: JSZip, name: string) {
  const wbXml = await zip.file('xl/workbook.xml')!.async('string');
  const rid = wbXml.match(new RegExp(`<sheet [^>]*name="${name}"[^>]*r:id="(rId\\d+)"`))?.[1];
  const rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string');
  const rel = (re: RegExp) => rels.match(re)?.[1];
  const target = rid
    ? rel(new RegExp(`<Relationship [^>]*Id="${rid}"[^>]*Target="([^"]+)"`)) ?? rel(new RegExp(`<Relationship [^>]*Target="([^"]+)"[^>]*Id="${rid}"`))
    : undefined;
  if (!target) throw new Error(`"${name}" sheet not found in the layout workbook`);
  return 'xl/' + target.replace(/^\/?(xl\/)?/, '');
}

const SUMMARY_FIRST = 27; // first module row of the layout's Test Summary table (row 26 is its header)

/**
 * The Test Summary table lists one row per module of the exported cases (the layout's rows are the Sprint 1 modules),
 * followed by Total and Total %; its formulas count the "Test Case" sheet by module (column B, or countCol) and status.
 * The charts plot Total.
 */
export async function writeSummary(zip: JSZip, modules: string[], countCol = 'B') {
  const sheetPath = await sheetPathOf(zip, 'Test Summary');
  let xml = await zip.file(sheetPath)!.async('string');
  const rows = [...xml.matchAll(/<row r="(\d+)"[^>]*>[\s\S]*?<\/row>/g)];
  const byNum = new Map(rows.map((m) => [Number(m[1]), m[0]]));
  const oldTotal = rows.find((m) => /<t>Total<\/t>/.test(m[0]));
  if (!oldTotal || !modules.length) return;
  const oldTotalN = Number(oldTotal[1]);
  const lastOld = Number(rows[rows.length - 1][1]);
  const renumber = (row: string, from: number, to: number) =>
    row.replace(new RegExp(`(<row r=")${from}"`), `$1${to}"`).replace(new RegExp(`(r="[A-Z]+)${from}"`, 'g'), `$1${to}"`);

  const total = SUMMARY_FIRST + modules.length;
  const out: string[] = rows.filter((m) => Number(m[1]) < SUMMARY_FIRST).map((m) => m[0]);
  modules.forEach((mod, i) => {
    const n = SUMMARY_FIRST + i;
    out.push(renumber(byNum.get(SUMMARY_FIRST)!, SUMMARY_FIRST, n)
      .replace(/<t>[^<]*<\/t>/, `<t>${esc(mod)}</t>`)
      .replace(new RegExp(`A${SUMMARY_FIRST}([,)])`, 'g'), `A${n}$1`)
      .replace(/'Test Case'!B:B/g, `'Test Case'!${countCol}:${countCol}`));
  });
  out.push(renumber(oldTotal[0], oldTotalN, total).replace(/SUM\(([A-Z])\d+:([A-Z])\d+\)/g, `SUM($1${SUMMARY_FIRST}:$2${total - 1})`));
  out.push(renumber(byNum.get(oldTotalN + 1)!, oldTotalN + 1, total + 1)
    .replace(/IFERROR\(([A-Z])\d+\/\$B\$\d+/g, `IFERROR($1${total}/$B$${total}`));
  const blank = byNum.get(oldTotalN + 2)!;
  const last = Math.max(lastOld, total + 2);
  for (let n = total + 2; n <= last; n++) out.push(renumber(blank, oldTotalN + 2, n));

  xml = xml
    .replace(/<sheetData>[\s\S]*<\/sheetData>/, `<sheetData>${out.join('')}</sheetData>`)
    .replace(/<dimension ref="A1:([A-Z]+)\d+"/, `<dimension ref="A1:$1${last}"`);
  zip.file(sheetPath, xml);
  await dropDuplicateCharts(zip);
  for (const f of zip.file(/^xl\/charts\/chart\d+\.xml$/)) {
    const chart = await f.async('string');
    zip.file(f.name, chart.replace(/<val><numRef><f>'Test Summary'!\$C\$\d+:\$I\$\d+<\/f>/g, `<val><numRef><f>'Test Summary'!$C$${total}:$I$${total}</f>`));
  }
}

/**
 * The layout holds a second, bare "Overall Test Execution" chart at the same place as the team's styled one, so the
 * exported sheet showed two overlapping charts. Keep only the first chart of each drawing (with its part and links).
 */
async function dropDuplicateCharts(zip: JSZip) {
  let types = await zip.file('[Content_Types].xml')!.async('string');
  for (const d of zip.file(/^xl\/drawings\/drawing\d+\.xml$/)) {
    const relsPath = d.name.replace('xl/drawings/', 'xl/drawings/_rels/') + '.rels';
    const relsFile = zip.file(relsPath);
    if (!relsFile) continue;
    let xml = await d.async('string');
    let rels = await relsFile.async('string');
    const anchors = [...xml.matchAll(/<((?:xdr:)?(?:oneCellAnchor|twoCellAnchor|absoluteAnchor))\b[\s\S]*?<\/\1>/g)]
      .filter((m) => /<c:chart\b/.test(m[0]));
    for (const a of anchors.slice(1)) {
      const rid = a[0].match(/r:id="([^"]+)"/)?.[1];
      const rel = rid && rels.match(new RegExp(`<Relationship [^>]*Id="${rid}"[^>]*/>`))?.[0];
      const target = rel?.match(/Target="([^"]+)"/)?.[1];
      xml = xml.replace(a[0], '');
      if (rel) rels = rels.replace(rel, '');
      if (target) {
        const part = target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join('xl/drawings', target));
        zip.remove(part);
        zip.remove(part.replace(/([^/]+)$/, '_rels/$1.rels'));
        types = types.replace(new RegExp(`<Override [^>]*PartName="/${part.replace(/[.]/g, '\\.')}"[^>]*/>`), '');
      }
    }
    zip.file(d.name, xml);
    zip.file(relsPath, rels);
  }
  zip.file('[Content_Types].xml', types);
}

/**
 * The test case workbook: every (non-trashed) test case from the dashboard, or only those in the chosen groups, with its latest result (Actual Result, Status,
 * Executed By, Execution Date, Notes/Comments), in the layout of server/templates/test-case-layout.xlsx. Only the
 * "Test Case" sheet rows are rewritten; styles and the other sheets (Test Summary formulas count by column) are kept.
 */
export async function buildResultsWorkbook(opts: { groupIds?: number[]; name?: string } = {}): Promise<{
  buffer: Buffer; fileName: string; groupNames: string; cases: number; counts: Record<string, number>;
}> {
  const groups = groupsForExport(opts.groupIds ?? []);
  const zip = await JSZip.loadAsync(fs.readFileSync(LAYOUT));

  const sheetPath = await sheetPathOf(zip, 'Test Case');
  let xml = await zip.file(sheetPath)!.async('string');

  // Template rows: header (1), a data row (2) and the empty filler row (the last one).
  const rows = [...xml.matchAll(/<row r="(\d+)"([^>]*)>[\s\S]*?<\/row>/g)];
  const header = rows.find((m) => m[1] === '1')![0];
  const dataTpl = rows.find((m) => m[1] === '2')!;
  const blankTpl = rows[rows.length - 1];
  const dataStyles = stylesOf(dataTpl[0]);
  const blankStyles = stylesOf(blankTpl[0]);

  // Like the Test cases tab: a case never run but given a status by hand keeps it under run 0.
  const latest = new Map<string, Row>(
    (db.prepare(`
      SELECT t.id, CASE WHEN o.run_id = COALESCE(r.run_id, 0) THEN o.status ELSE r.status END AS status, r.status AS auto_status,
             r.error, r.run_id, COALESCE(u.started_at, o.updated_at) AS started_at, o.comment AS comment,
             COALESCE(o.run_id = COALESCE(r.run_id, 0), 0) AS overridden
      FROM test_cases t
      LEFT JOIN results r ON r.test_case_id = t.id AND r.run_id = ${LATEST_RUN('t.id')}
      LEFT JOIN runs u ON u.id = r.run_id
      LEFT JOIN status_override o ON o.test_case_id = t.id
      WHERE r.run_id IS NOT NULL OR o.run_id = 0`).all() as Row[]).map((r) => [r.id, r]),
  );
  const inGroups = groups.length
    ? ` AND id IN (SELECT test_case_id FROM case_group_members WHERE group_id IN (${groups.map(() => '?').join(', ')}))`
    : '';
  const cases = db.prepare(`SELECT * FROM test_cases WHERE ${NOT_TRASHED('id')}${inGroups} ORDER BY CAST(SUBSTR(id, 4) AS INTEGER)`)
    .all(...groups.map((g) => g.id)) as Row[];

  // The Module column and the Test Summary rows both use the Test Report's rows (the case's Jira ticket / story title,
  // else its dashboard module), so each case maps straight to its summary row.
  const { rowOf, rowOrder } = ticketRows(cases);
  const reportModule = (t: Row) => String(rowOf.get(t.id) || t.module || '');
  const settings = exportSettings();
  const out = [header];
  const counts: Record<string, number> = {};
  cases.forEach((t, i) => {
    const v: Record<string, string> = { ...caseValues(t, latest.get(t.id), settings), B: reportModule(t) };
    counts[v.L] = (counts[v.L] ?? 0) + 1;
    out.push(rowXml(i + 2, dataTpl[2], dataStyles, v));
  });
  const last = cases.length + 1;
  for (let n = last + 1; n <= Math.max(MIN_ROWS, last); n++) out.push(rowXml(n, blankTpl[2], blankStyles));

  xml = xml
    .replace(/<sheetData>[\s\S]*<\/sheetData>/, `<sheetData>${out.join('')}</sheetData>`)
    .replace(/<dimension ref="[^"]*"/, `<dimension ref="A1:AA${Math.max(MIN_ROWS, last)}"`)
    .replace(/sqref="([A-Z]+)2:([A-Z]+)\d+"/g, `sqref="$12:$2${Math.max(last, 2)}"`); // dropdowns cover exactly the data rows
  zip.file(sheetPath, xml);
  const modules = [...new Set(cases.map(reportModule).filter((m) => m.trim()))]
    .sort((a, b) => (rowOrder.get(a) ?? 1e9) - (rowOrder.get(b) ?? 1e9)); // stable: rows without a ticket keep case order
  await writeSummary(zip, modules);
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const names = groups.map((g) => g.name);
  return { buffer, fileName: exportFileName(opts.name ?? '', names), groupNames: joinNames(names), cases: cases.length, counts };
}
