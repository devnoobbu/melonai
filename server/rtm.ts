import fs from 'node:fs';
import JSZip from 'jszip';
import { rawCodesOf, brdCodesOf, latestCases } from './story-refs';
import { currentBugs } from './bugs';
import { clip } from './failure-text';
import { exportSettings } from './export-settings';
import { newestKnowledgeXlsx } from './knowledge';
import type { RtmExportInfo } from './rtm-exports';
import * as project from './project';

// Requirements Traceability Matrix (Export results -> RTM). The BA's workbook is the template: the newest
// "...Traceability Matrix" / "RTM" .xlsx in the Melon Chat's Project knowledge. Only the QA columns (Test Case No.,
// Test Case details, Compliance Level, Remarks) are filled; the BA / SA columns are copied as they are. A row's code
// (column A) is matched with the cases' Requirement IDs ("SL-005/AC7" counts for SL-005; a Jira key such as PROJ-40
// counts for its story's BRD code). The workbook is never revised: no rows are added, and codes that match no row are
// only listed in the dialog. Column K is grouped by Feature, or worded as test scenarios by
// a background Claude Code run (the dashboard runs it in the Melon Chat and passes the reply here).

type Row = Record<string, any>;
export class RtmError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export const RTM_NAME = /traceability|\brtm\b/i;
// The template's dropdown in the QA Compliance Level column.
const MET = 'Met', PARTIAL = 'Partially Met', NOT_MET = 'Not Met';
// Rows the tester merged into another requirement: their Remarks start with this line (cases come from the story's BRD codes).
const MERGED: Record<string, string> = {};
// Rows whose code cell is damaged in the BA's workbook: read as the code the row really is (the cell itself is not changed).
const MISTYPED: Record<string, string> = { '-005]': 'TR-004' };
const TEXT_STYLE = '20'; // the template's style for filled QA cells: wrapped, top-aligned

const today = () => new Date().toISOString().slice(0, 10);
const num = (id: string) => Number(String(id).replace(/\D/g, '')) || 0;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');
const colNum = (c: string) => [...c].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const colName = (n: number): string => (n > 26 ? colName(Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + ((n - 1) % 26));

/** "TC-101 to TC-105, TC-107": runs of consecutive case numbers. */
export function idRanges(ids: string[]) {
  const sorted = [...new Set(ids)].sort((a, b) => num(a) - num(b));
  const out: string[] = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j + 1 < sorted.length && num(sorted[j + 1]) === num(sorted[j]) + 1) j++;
    out.push(j > i ? `${sorted[i]} to ${sorted[j]}` : sorted[i]);
    i = j + 1;
  }
  return out.join(', ');
}

// ---- template ----

interface Template { name: string; uploadedAt: string; file: string }

function findTemplate(): Template {
  const t = newestKnowledgeXlsx(RTM_NAME);
  if (!t) throw new RtmError('No RTM template found. Upload the Requirements Traceability Matrix (.xlsx) in Melon Chat → Project knowledge.', 404);
  if (t.missing) throw new RtmError(`The RTM template "${t.name}" is listed in Project knowledge but its file is missing. Upload it again.`, 404);
  return { name: t.name, uploadedAt: t.uploadedAt, file: t.file };
}

interface Cell { col: string; xml: string; value: string }
interface SheetRow { n: number; xml: string; cells: Cell[] }
interface Sheet {
  zip: JSZip; path: string; xml: string; rows: Map<number, SheetRow>;
  codeCol: string; qaCols: [string, string, string, string]; headerRow: number;
  data: { n: number; code: string; description: string }[];
}

const cellRe = /<c r="([A-Z]+)(\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;

function parseRows(xml: string, strings: string[]) {
  const rows = new Map<number, SheetRow>();
  for (const m of xml.matchAll(/<row r="(\d+)"[^>]*?(?:\/>|>[\s\S]*?<\/row>)/g)) {
    const cells: Cell[] = [];
    for (const c of m[0].matchAll(cellRe)) {
      const attrs = c[3], inner = c[4] ?? '';
      let value = '';
      if (/t="s"/.test(attrs)) value = strings[Number(inner.match(/<v>(\d+)<\/v>/)?.[1])] ?? '';
      else if (/t="inlineStr"/.test(attrs)) value = decode([...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join(''));
      else value = decode(inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? '');
      cells.push({ col: c[1], xml: c[0], value });
    }
    rows.set(Number(m[1]), { n: Number(m[1]), xml: m[0], cells });
  }
  return rows;
}

async function loadSheet(file: string): Promise<Sheet> {
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const wb = await zip.file('xl/workbook.xml')?.async('string');
  const rels = await zip.file('xl/_rels/workbook.xml.rels')?.async('string');
  if (!wb || !rels) throw new RtmError('The RTM template is not a valid .xlsx workbook.');
  const ssXml = await zip.file('xl/sharedStrings.xml')?.async('string') ?? '';
  const strings = [...ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => decode([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')));
  const sheets = [...wb.matchAll(/<sheet [^>]*?name="([^"]+)"[^>]*?r:id="([^"]+)"/g)].map((m) => {
    const target = rels.match(new RegExp(`Id="${m[2]}"[^>]*?Target="([^"]+)"|Target="([^"]+)"[^>]*?Id="${m[2]}"`));
    const t = (target?.[1] ?? target?.[2] ?? '').replace(/^\/?xl\//, '');
    return { name: decode(m[1]), path: `xl/${t}` };
  });
  // The "RTM" sheet, else the first sheet with a "Test Case No." heading.
  for (const s of [...sheets.filter((x) => /^rtm$/i.test(x.name)), ...sheets.filter((x) => !/^rtm$/i.test(x.name))]) {
    const xml = await zip.file(s.path)?.async('string');
    if (!xml) continue;
    const rows = parseRows(xml, strings);
    for (const r of rows.values()) {
      const tc = r.cells.find((c) => /^test case no\.?$/i.test(c.value.trim()));
      const code = r.cells.find((c) => /brd reference/i.test(c.value));
      if (!tc || !code) continue;
      const j = colNum(tc.col);
      const qaCols = [colName(j), colName(j + 1), colName(j + 2), colName(j + 3)] as Sheet['qaCols'];
      const desc = colName(colNum(code.col) + 1);
      const data = [...rows.values()].filter((x) => x.n > r.n).map((x) => ({
        n: x.n, code: ((v) => MISTYPED[v] ?? v)((x.cells.find((c) => c.col === code.col)?.value ?? '').trim()), description: x.cells.find((c) => c.col === desc)?.value ?? '',
      })).filter((x) => x.code);
      return { zip, path: s.path, xml, rows, codeCol: code.col, qaCols, headerRow: r.n, data };
    }
  }
  throw new RtmError('The RTM template has no sheet with "BRD Reference No." and "Test Case No." headings.');
}

/** Set (or add) cells of one row, keeping the other cells and the column order. */
function writeRow(sheet: Sheet, n: number, values: Record<string, string>, style?: Record<string, string>) {
  const row = sheet.rows.get(n) ?? { n, xml: `<row r="${n}"></row>`, cells: [] };
  const cells = new Map(row.cells.map((c) => [c.col, c.xml]));
  for (const [col, v] of Object.entries(values)) {
    const old = cells.get(col);
    const s = style?.[col] ?? old?.match(/ s="(\d+)"/)?.[1];
    const sa = s ? ` s="${s}"` : '';
    cells.set(col, v ? `<c r="${col}${n}"${sa} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>` : `<c r="${col}${n}"${sa}/>`);
  }
  const open = row.xml.match(/^<row[^>]*?(?=\/?>)/)![0];
  const body = [...cells.entries()].sort((a, b) => colNum(a[0]) - colNum(b[0])).map((e) => e[1]).join('');
  const xml = `${open}>${body}</row>`;
  // (function replacements: cell text may contain "$", which a replacement string would treat as a pattern)
  if (sheet.rows.has(n)) sheet.xml = sheet.xml.replace(row.xml, () => xml);
  else {
    // A row the template does not have yet: insert it before the first higher row, else at the end of sheetData.
    const next = [...sheet.rows.keys()].filter((k) => k > n).sort((a, b) => a - b)[0];
    sheet.xml = next ? sheet.xml.replace(sheet.rows.get(next)!.xml, (m) => xml + m) : sheet.xml.replace('</sheetData>', () => `${xml}</sheetData>`);
  }
  sheet.rows.set(n, { n, xml, cells: [] });
}

// ---- cases per requirement ----

interface Case { id: string; module: string; feature: string; name: string; status: string; note: string }
interface Requirement { code: string; cases: Case[] }

/**
 * Cases per template row. A Requirement ID that is a row code (column A) counts for that row; a Jira key (PROJ-40) or
 * older story code counts for the row(s) of its story's BRD code. Codes that reach no row are only reported: the BA's
 * workbook is never given new rows.
 */
function requirements(inTemplate: Set<string>) {
  const byCode = new Map<string, Case[]>();
  const notInRtm = new Map<string, string[]>();
  const unlinked: string[] = [];
  for (const r of latestCases()) {
    const c: Case = { id: r.id, module: r.module ?? '', feature: r.feature ?? '', name: r.name ?? '', status: r.status === 'Skipped' ? 'Blocked' : (r.status ?? 'Not Run'), note: r.note ?? '' };
    const codes = rawCodesOf(r.requirement_ids).map((x) => x.toUpperCase());
    if (!codes.length) unlinked.push(r.id);
    const rows = new Set<string>();
    for (const code of codes) {
      const hits = inTemplate.has(code) ? [code] : brdCodesOf(code).filter((b) => inTemplate.has(b));
      if (!hits.length) notInRtm.set(code, [...(notInRtm.get(code) ?? []), c.id]);
      hits.forEach((h) => rows.add(h));
    }
    for (const row of rows) byCode.set(row, [...(byCode.get(row) ?? []), c]);
  }
  return { byCode, notInRtm, unlinked };
}

// ---- column K: scenario lines ----

interface Scenario { title: string; cases: string[] }

/** Plain wording: one line per Feature (module when there is no feature). */
function featureScenarios(cases: Case[]): Scenario[] {
  const g = new Map<string, string[]>();
  for (const c of cases) { const k = c.feature || c.module || 'Other'; g.set(k, [...(g.get(k) ?? []), c.id]); }
  return [...g.entries()].map(([title, ids]) => ({ title, cases: ids }));
}

/** Claude's reply: the first JSON object in the text (it may be wrapped in a ```json fence). */
function parseWording(text: string): Map<string, Scenario[]> | null {
  const t = String(text ?? '');
  const start = t.indexOf('{'), end = t.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let j: Row;
  try { j = JSON.parse(t.slice(start, end + 1)); } catch { return null; }
  const out = new Map<string, Scenario[]>();
  for (const r of Array.isArray(j?.requirements) ? j.requirements : []) {
    const code = String(r?.code ?? '').trim().toUpperCase();
    if (!code || !Array.isArray(r.scenarios)) continue;
    out.set(code, r.scenarios.map((s: Row) => ({ title: clip(String(s?.title ?? '').replace(/\s+/g, ' ').trim(), 140), cases: (Array.isArray(s?.cases) ? s.cases : []).map((x: unknown) => String(x).trim().toUpperCase()) })));
  }
  return out;
}

/** Keep only real case IDs of this requirement, each once; cases Claude left out get their Feature line. */
function checkScenarios(proposed: Scenario[], cases: Case[]) {
  const own = new Set(cases.map((c) => c.id));
  const used = new Set<string>();
  let dropped = 0;
  const kept: Scenario[] = [];
  for (const s of proposed) {
    const ids = s.cases.filter((id) => { const ok = own.has(id) && !used.has(id); if (!ok) dropped++; else used.add(id); return ok; });
    if (s.title && ids.length) kept.push({ title: s.title, cases: ids });
  }
  const rest = cases.filter((c) => !used.has(c.id));
  return { scenarios: [...kept, ...featureScenarios(rest)], dropped, filledIn: rest.length };
}

// ---- columns L and M ----

function compliance(cases: Case[], bugs: Map<string, string>) {
  if (!cases.length) return { level: '', remarks: 'No test cases mapped to this requirement yet.' };
  const by = (s: string) => cases.filter((c) => c.status === s);
  const passed = by('Passed'), failed = by('Failed'), blocked = by('Blocked');
  const notRun = cases.filter((c) => !['Passed', 'Failed', 'Blocked'].includes(c.status));
  const level = passed.length === cases.length ? MET : passed.length ? PARTIAL : failed.length ? NOT_MET : '';
  const lines = [`Passed ${passed.length} of ${cases.length} test case${cases.length === 1 ? '' : 's'}.`];
  const reason = (text: string) => clip(String(text || 'no detail').split('\n').map((l) => l.trim()).find(Boolean)?.replace(/^(Error|Blocked):\s*/i, '') ?? '', 120);
  if (failed.length) lines.push(`Failed: ${failed.map((c) => `${c.id} (${reason(bugs.get(c.id) ?? c.note)})`).join('; ')}`);
  if (blocked.length) lines.push(`Blocked: ${blocked.map((c) => `${c.id} (${reason(c.note)})`).join('; ')}`);
  if (notRun.length) lines.push(`Not executed: ${idRanges(notRun.map((c) => c.id))}`);
  if (!level && !failed.length) lines.push('Not tested yet: no case has passed or failed.');
  return { level, remarks: lines.join('\n') };
}

// ---- API ----

const SYSTEM = () => `You write the "Test Case details" column of a Requirements Traceability Matrix for ${project.appLabel()}.
For each requirement you get its test cases (ID | feature | test case name). Group them into test scenarios: high-level functionality to test, not steps.
- Usually 2-8 scenarios per requirement; fewer for small ones. Group related cases; keep the order of the case IDs where you can.
- "title": short, Title Case, like "Edit, Deactivate and Remove User Account" or "Role-Based Access After SSO Login". No IDs or numbering in the title.
- "cases": the IDs of the cases in that scenario. Use every case of a requirement exactly once, and only the IDs listed under it.
You cannot use tools and must not ask questions. Reply with ONE JSON object and nothing else:
{"requirements":[{"code":"SL-001","scenarios":[{"title":"...","cases":["TC-101","TC-102"]}]}]}`;

/** What the dialog shows, and the prompt for the background Claude Code run. */
export async function rtmPlan() {
  const tpl = findTemplate();
  const sheet = await loadSheet(tpl.file);
  const { byCode, notInRtm, unlinked } = requirements(new Set(sheet.data.map((d) => d.code.toUpperCase())));
  const order = sheet.data.map((d) => d.code.toUpperCase()).filter((c) => byCode.has(c));
  const desc = new Map(sheet.data.map((d) => [d.code.toUpperCase(), d.description]));
  const text = [
    'Write the scenario lines for these requirements of the Requirements Traceability Matrix.',
    ...order.map((code) => [
      `\n## ${code}${desc.get(code) ? ` - ${clip(desc.get(code)!.replace(/\s+/g, ' '), 300)}` : ''}`,
      ...byCode.get(code)!.map((c) => `${c.id} | ${c.feature || c.module || '-'} | ${clip(c.name, 160)}`),
    ].join('\n')),
  ].join('\n');
  return {
    template: { name: tpl.name, uploadedAt: tpl.uploadedAt },
    rows: sheet.data.length,
    mapped: order.length,
    cases: [...new Set([...byCode.values()].flat().map((c) => c.id))].length,
    noCases: sheet.data.filter((d) => !byCode.has(d.code.toUpperCase())).map((d) => d.code),
    notInRtm: [...notInRtm.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })).map(([code, ids]) => ({ code, cases: idRanges(ids) })),
    unlinked, remarks: exportSettings().rtmRemarks,
    prompt: { system: SYSTEM(), text },
  };
}

/** Fill the QA columns and return the workbook. wording: Claude's reply text, or empty for the plain Feature lines. */
export async function buildRtm(body: Row): Promise<{ buffer: Buffer; fileName: string; summary: Row; info: RtmExportInfo }> {
  const tpl = findTemplate();
  const sheet = await loadSheet(tpl.file);
  const { byCode } = requirements(new Set(sheet.data.map((d) => d.code.toUpperCase())));
  const bugs = new Map(currentBugs().map((b) => [b.id, b.title]));
  const wording = String(body?.wording ?? '').trim() ? parseWording(String(body.wording)) : null;
  const [J, K, L, M] = sheet.qaCols;
  const withRemarks = exportSettings().rtmRemarks; // Settings → Export results; off = Remarks left empty
  const style = { [J]: TEXT_STYLE, [K]: TEXT_STYLE, [M]: TEXT_STYLE };
  const summary = { worded: 0, featureLines: 0, dropped: 0, filledIn: 0, wordingUnreadable: !!String(body?.wording ?? '').trim() && !wording };
  const levels: Record<string, number> = {};
  let ts = 0;

  const fill = (n: number, code: string) => {
    const cases = byCode.get(code) ?? [];
    const result = compliance(cases, bugs);
    const { level } = result;
    const remarks = MERGED[code] && cases.length ? `${MERGED[code]}\n${result.remarks}` : result.remarks;
    if (cases.length) levels[level || 'Not tested'] = (levels[level || 'Not tested'] ?? 0) + 1;
    let lines = '';
    if (cases.length) {
      const proposed = wording?.get(code);
      let scenarios: Scenario[];
      if (proposed?.length) {
        const r = checkScenarios(proposed, cases);
        scenarios = r.scenarios; summary.worded++; summary.dropped += r.dropped; summary.filledIn += r.filledIn;
      } else { scenarios = featureScenarios(cases); summary.featureLines++; }
      lines = scenarios.map((s) => `TS-${String(++ts).padStart(3, '0')} - ${s.title} (${idRanges(s.cases)})`).join('\n');
    }
    writeRow(sheet, n, {
      [J]: cases.length ? `${idRanges(cases.map((c) => c.id))}\n(${cases.length} test case${cases.length === 1 ? '' : 's'})` : '',
      [K]: lines, [L]: level, [M]: withRemarks ? remarks : '',
    }, style);
  };

  for (const d of sheet.data) fill(d.n, d.code.toUpperCase());
  sheet.zip.file(sheet.path, sheet.xml);

  const raw = String(body?.name ?? '').replace(/\.xlsx$/i, '');
  const clean = raw.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '') || `Requirements Traceability Matrix ${today()}`;
  const mapped = sheet.data.filter((d) => byCode.has(d.code.toUpperCase()));
  const info: RtmExportInfo = {
    templateName: tpl.name, mapped: mapped.length, levels, worded: summary.worded > 0,
    cases: new Set(mapped.flatMap((d) => byCode.get(d.code.toUpperCase())!.map((c) => c.id))).size,
  };
  return { buffer: await sheet.zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }), fileName: `${clean}.xlsx`, summary, info };
}
