import fs from 'node:fs';
import JSZip from 'jszip';
import { listTestData } from './test-data';
import { newestKnowledgeXlsx } from './knowledge';
import * as project from './project';

// Test Data Document (Export results -> Test Data). The team's "Test Data Document" .xlsx (newest in Melon Chat -> Project
// knowledge) is the template: one row per item of the dashboard's Test data tab (Unique ID, Description, Responsibility,
// Period Needed, Resetting Needs, Archive or Dispose). The columns the tab does not keep get a default per category that the
// dialog can edit. Passwords are never exported: only the item's name, value and notes.

export class TestDataExportError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export const TEMPLATE_NAME = /test\s*data\s*document/i;
const COLS = ['A', 'B', 'C', 'D', 'E', 'F'];
const FIRST_ROW = 9; // the template's sample row
const KEEP_ROWS = 3; // the template's styled rows 9-11: kept as empty rows when there is less data

export interface DataRow { id: string; description: string; responsibility: string; period: string; reset: string; archive: string }
export interface TestDataExportInput {
  categories?: string[]; name?: string; rows?: Partial<DataRow>[];
  info?: { projectName?: string; projectDescription?: string; preparedBy?: string; reviewedBy?: string };
}

const CODES: Record<string, string> = { Accounts: 'ACC', Environments: 'ENV', 'Input formats': 'FMT', 'Sample values': 'VAL', Other: 'OTH' };
const DEFAULTS: Record<string, Omit<DataRow, 'id' | 'description'>> = {
  Accounts: { responsibility: 'QA Engineer (keeps the test accounts)', period: 'Whole testing phase', reset: 'Restore the role and password if a test changes them', archive: 'Disable the accounts when testing ends' },
  Environments: { responsibility: 'QA Engineer with the DevOps team', period: 'Whole testing phase', reset: 'Redeploy / refresh the environment data before a regression run', archive: 'Keep the URL and version in the test report' },
  'Input formats': { responsibility: 'QA Engineer', period: 'Whole testing phase', reset: 'None: generated fresh for each run', archive: 'Dispose of generated records after the run' },
  'Sample values': { responsibility: 'QA Engineer', period: 'Whole testing phase', reset: 'Restore the original values before each run', archive: 'Keep as the baseline for the next cycle' },
  Other: { responsibility: 'QA Engineer', period: 'Whole testing phase', reset: 'As needed before each run', archive: 'Archive with the test report' },
};

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clean = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '');
const day = () => new Date().toISOString().slice(0, 10);

function template() {
  const t = newestKnowledgeXlsx(TEMPLATE_NAME);
  if (!t) throw new TestDataExportError('No test data template found. Upload the Test Data Document (.xlsx) in Melon Chat → Project knowledge.', 404);
  if (t.missing) throw new TestDataExportError(`The test data template "${t.name}" is listed in Project knowledge but its file is missing. Upload it again.`, 404);
  return t;
}

/** The default rows: the Test data tab's items of the chosen categories (none = all), numbered per category. */
function defaultRows(categories: string[]): DataRow[] {
  const items = listTestData().filter((d) => !categories.length || categories.includes(d.category));
  const seen: Record<string, number> = {};
  return items.map((d) => {
    const n = (seen[d.category] = (seen[d.category] ?? 0) + 1);
    const text = [d.value ? `${d.label}: ${d.value}` : d.label, d.notes.trim()].filter(Boolean).join('\n');
    return { id: `TDR-${CODES[d.category] ?? 'OTH'}-${String(n).padStart(3, '0')}`, description: text, ...(DEFAULTS[d.category] ?? DEFAULTS.Other) };
  });
}

/** What the dialog shows: the template, the categories with their counts and the default rows (editable). */
export function testDataPlan(body: TestDataExportInput) {
  const t = template();
  const all = listTestData();
  const categories = Object.keys(CODES).map((name) => ({ name, count: all.filter((d) => d.category === name).length }));
  return { template: { name: t.name, uploadedAt: t.uploadedAt }, categories, rows: defaultRows(body.categories ?? []) };
}

type Cell = { s?: string; v?: string };
const cellXml = (col: string, n: number, c: Cell) => {
  const sa = c.s ? ` s="${c.s}"` : '';
  return c.v ? `<c r="${col}${n}"${sa} t="inlineStr"><is><t xml:space="preserve">${esc(c.v)}</t></is></c>` : `<c r="${col}${n}"${sa}/>`;
};
const lines = (t: string, chars: number) => String(t ?? '').split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / chars)), 0);

export async function buildTestData(body: TestDataExportInput): Promise<{ buffer: Buffer; fileName: string }> {
  const tpl = template();
  const info = body.info ?? {};
  const zip = await JSZip.loadAsync(fs.readFileSync(tpl.file));
  const sheetPath = 'xl/worksheets/sheet1.xml';
  let xml = await zip.file(sheetPath)?.async('string');
  const strings = await zip.file('xl/sharedStrings.xml')?.async('string');
  if (!xml || !strings || !/Archive or Dispose/i.test(strings)) throw new TestDataExportError('The test data template does not have the expected "Archive or Dispose" layout.');

  // Rows 1-8 stay as they are; the project fields go into the cells under their labels.
  const rows = new Map<number, string>();
  for (const m of xml.matchAll(/<row r="(\d+)"[^>]*?(?:\/>|>[\s\S]*?<\/row>)/g)) rows.set(Number(m[1]), m[0]);
  const setCell = (n: number, col: string, text: string) => {
    const row = rows.get(n);
    if (!row) return;
    rows.set(n, row.replace(new RegExp(`<c r="${col}${n}"([^>]*?)(?:\\s+t="s")?(?:/>|>[\\s\\S]*?</c>)`), (_m, attrs) => cellXml(col, n, { s: /\ss="(\d+)"/.exec(attrs)?.[1], v: text })));
  };
  const projectName = (info.projectName ?? '').trim() || project.projectName();
  setCell(1, 'A', `${projectName} TEST DATA`);
  setCell(3, 'A', projectName); setCell(3, 'D', (info.projectDescription ?? '').trim());
  setCell(5, 'A', (info.preparedBy ?? '').trim()); setCell(5, 'D', (info.reviewedBy ?? '').trim());

  // Data rows, in the look of the template's sample row 9.
  const data = (Array.isArray(body.rows) ? body.rows : defaultRows(body.categories ?? []))
    .map((r) => ({ id: String(r.id ?? '').trim(), description: String(r.description ?? '').trim(), responsibility: String(r.responsibility ?? '').trim(), period: String(r.period ?? '').trim(), reset: String(r.reset ?? '').trim(), archive: String(r.archive ?? '').trim() }))
    .filter((r) => Object.values(r).some(Boolean));
  const style = /<c r="A9"[^>]*?\ss="(\d+)"/.exec(rows.get(FIRST_ROW) ?? '')?.[1] ?? '11';
  const count = Math.max(data.length, KEEP_ROWS);
  for (let i = 0; i < count; i++) {
    const n = FIRST_ROW + i, r = data[i];
    const vals = r ? [r.id, r.description, r.responsibility, r.period, r.reset, r.archive] : COLS.map(() => '');
    const ht = Math.max(32.25, Math.max(...[[r?.description, 26], [r?.responsibility, 24], [r?.period, 24], [r?.reset, 24], [r?.archive, 24]].map(([t, c]) => lines(String(t ?? ''), c as number))) * 16 + 4);
    rows.set(n, `<row r="${n}" ht="${ht}" customHeight="1">${COLS.map((c, j) => cellXml(c, n, { s: style, v: vals[j] })).join('')}</row>`);
  }
  const last = FIRST_ROW + count - 1;
  xml = xml
    .replace(/<sheetData>[\s\S]*<\/sheetData>/, () => `<sheetData>${[...rows.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]).join('')}</sheetData>`)
    .replace(/<dimension ref="[^"]*"/, `<dimension ref="A1:T${Math.max(last, 20)}"`);
  zip.file(sheetPath, xml);

  const raw = clean(String(body.name ?? '').replace(/\.xlsx$/i, ''));
  const fileName = `${raw || `${clean(projectName) || project.PLATFORM_NAME} Test Data ${day()}`}.xlsx`;
  return { buffer: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }), fileName };
}
