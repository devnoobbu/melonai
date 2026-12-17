import fs from 'node:fs';
import JSZip from 'jszip';
import { sprintLists, boardBugs, JiraIssue } from './jira';
import { newestKnowledgeXlsx } from './knowledge';
import { db, NOT_TRASHED } from './db';
import { sheetPathOf, stylesOf } from './export';
import * as project from './project';

// Defect Tracker (Export results -> Defect Tracker). The team's "Defect Tracker Template" .xlsx (newest in Melon Chat ->
// Project knowledge) is the template; its "Defect Tracker" sheet gets one row per Bug ticket of the Jira board, cancelled
// tickets left out. A bug belongs to the first sprint it was on (the sprint it was reported in), so a bug carried over from
// Sprint 3 into Sprint 4 is listed under Sprint 3 only. The tickets follow the tester's format (Bug Description, Test
// Scenario, Test Environment, Test Data, Test Steps, Expected Result, Actual Result, Evidence), split into the columns.
// Jira has no severity and uses its own statuses: the dialog maps Jira status / priority to the template's lists.

export class DefectTrackerError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export const TEMPLATE_NAME = /defect\s*tracker/i;
const NO_SPRINT = 'No sprint';
export const TRACKER_STATUSES = ['New', 'Assigned', 'Open', 'Fixed', 'Pending Retest', 'Retest', 'Verified', 'Closed', 'Re-Opened', 'Deferred', 'Duplicated', 'Not a Bug', 'Rejected'];
export const SEVERITIES = ['Blocker', 'Critical', 'Major', 'Minor'];
export const PRIORITIES = ['P1', 'P2', 'P3'];

export interface DefectTrackerInput {
  sprints?: string[]; name?: string;
  statusMap?: Record<string, string>; severityMap?: Record<string, string>; priorityMap?: Record<string, string>;
  browser?: string; os?: string;
}

export const isCancelled = (i: JiraIssue) => /cancel/i.test(i.status) || /cancel/i.test(i.resolution);

/** Default Jira status → template status: by name first, then by Jira's status category. */
function defaultStatus(status: string, category: string) {
  const s = status.toLowerCase();
  if (/reopen/.test(s)) return 'Re-Opened';
  if (/ready for (qa|test)|pending (qa|retest|test)/.test(s)) return 'Pending Retest';
  if (/\b(qa|test|testing|retest|uat)\b/.test(s)) return 'Retest';
  if (/review|fixed|resolved|merged|deploy/.test(s)) return 'Fixed';
  if (/verified/.test(s)) return 'Verified';
  if (/defer|hold/.test(s)) return 'Deferred';
  if (/duplicate/.test(s)) return 'Duplicated';
  if (/not a bug/.test(s)) return 'Not a Bug';
  if (/reject|won'?t/.test(s)) return 'Rejected';
  if (/progress/.test(s)) return 'Open';
  if (category === 'done' || /done|closed/.test(s)) return 'Closed';
  if (category === 'indeterminate') return 'Open';
  return 'New';
}
const DEFAULT_SEVERITY: Record<string, string> = { Highest: 'Critical', High: 'Major', Medium: 'Minor', Low: 'Minor', Lowest: 'Minor' };
const DEFAULT_PRIORITY: Record<string, string> = { Highest: 'P1', High: 'P1', Medium: 'P2', Low: 'P3', Lowest: 'P3' };

function template() {
  const t = newestKnowledgeXlsx(TEMPLATE_NAME);
  if (!t) throw new DefectTrackerError('No defect tracker template found. Upload the Defect Tracker Template (.xlsx) in Melon Chat → Project knowledge.', 404);
  if (t.missing) throw new DefectTrackerError(`The defect tracker template "${t.name}" is listed in Project knowledge but its file is missing. Upload it again.`, 404);
  return t;
}

/** Every Bug ticket with the sprint it was first on (the board's sprints oldest first, then the backlog). */
export async function bugsWithSprint() {
  const lists = await sprintLists();
  const sprintOf = new Map<string, string>();
  const order: string[] = [];
  if (lists) {
    const real = lists.groups.filter((g) => g.state !== 'backlog').sort((a, b) => (a.startDate || '9').localeCompare(b.startDate || '9'));
    for (const g of [...real, ...lists.groups.filter((g) => g.state === 'backlog')]) {
      order.push(g.name);
      for (const i of g.issues) if (!sprintOf.has(i.key)) sprintOf.set(i.key, g.name);
    }
  }
  order.push(NO_SPRINT);
  const { issues } = await boardBugs();
  return { order, bugs: issues.map((i) => ({ ...i, sprint: sprintOf.get(i.key) ?? NO_SPRINT })) };
}
type Bug = JiraIssue & { sprint: string };
const keyNum = (k: string) => Number(k.split('-').pop());

/** What the dialog shows: the template, the sprints with their bug counts, the bugs and the default mappings. */
export async function defectTrackerPlan() {
  return planOf(await bugsWithSprint());
}

function planOf({ order, bugs }: { order: string[]; bugs: Bug[] }) {
  const t = template();
  const kept = bugs.filter((b) => !isCancelled(b));
  const sprints = order.map((name) => ({ name, count: kept.filter((b) => b.sprint === name).length, cancelled: bugs.filter((b) => b.sprint === name && isCancelled(b)).length }))
    .filter((s) => s.count || s.cancelled);
  const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))];
  const jiraStatuses = uniq(kept.map((b) => b.status));
  const jiraPriorities = uniq(kept.map((b) => b.priority));
  return {
    template: { name: t.name, uploadedAt: t.uploadedAt },
    sprints, cancelled: bugs.length - kept.length,
    bugs: kept.sort((a, b) => keyNum(a.key) - keyNum(b.key))
      .map((b) => ({ key: b.key, summary: b.summary, status: b.status, priority: b.priority, sprint: b.sprint, url: b.url })),
    lists: { statuses: TRACKER_STATUSES, severities: SEVERITIES, priorities: PRIORITIES },
    defaults: {
      statusMap: Object.fromEntries(jiraStatuses.map((s) => [s, defaultStatus(s, kept.find((b) => b.status === s)?.statusCategory ?? '')])),
      severityMap: Object.fromEntries(jiraPriorities.map((p) => [p, DEFAULT_SEVERITY[p] ?? 'Major'])),
      priorityMap: Object.fromEntries(jiraPriorities.map((p) => [p, DEFAULT_PRIORITY[p] ?? 'P2'])),
    },
  };
}

// ---- the ticket text split into the template's columns ----

const HEADINGS: [RegExp, string][] = [
  [/^(bug\s+)?description$/i, 'description'], [/^test\s+scenario$/i, 'scenario'], [/^(test\s+)?environment$/i, 'environment'],
  [/^test\s+data$/i, 'data'], [/^(test\s+)?steps(\s+to\s+reproduce)?$/i, 'steps'], [/^expected(\s+results?)?$/i, 'expected'],
  [/^actual(\s+results?)?$/i, 'actual'], [/^(evidence|evidense|attachments?)$/i, 'evidence'], [/^pre-?\s?(requisites?|conditions?)$/i, 'prereq'],
  [/^figma$/i, 'figma'], [/^title$/i, 'title'],
];

/** Wiki markup to plain text: {{code}}, [text](url) / [text|url], "host (http://host)" and image tags. */
const plain = (s: string) => s
  .replace(/![^!\n|]+\.(png|jpe?g|gif|webp|mp4|mov)(\|[^!\n]*)?!/gi, '')
  .replace(/\{\{|\}\}/g, '')
  .replace(/\[([^\]|]+)\]\((https?:[^)]+)\)/g, '$1')
  .replace(/(\S+) \((https?:\/\/)?\1\)/g, '$1')
  .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

function sections(text: string) {
  const out: Record<string, string> = {};
  let cur = 'intro';
  for (const line of text.split('\n')) {
    const m = /^\s*([A-Za-z][A-Za-z -]{2,30}?)\s*:\s*(.*)$/.exec(line) ?? /^\s*([A-Za-z][A-Za-z -]{2,30}?)\s*$/.exec(line);
    const head = m && HEADINGS.find(([re]) => re.test(m[1].trim()));
    if (head) { cur = head[1]; if (m![2]) out[cur] = (out[cur] ? out[cur] + '\n' : '') + m![2]; continue; }
    out[cur] = (out[cur] ? out[cur] + '\n' : '') + line;
  }
  return out;
}

const numbered = (s: string) => {
  let n = 0;
  return s.split('\n').map((l) => l.trim()).filter(Boolean)
    .map((l) => (/^(-|\*|\d+[.)])\s+/.test(l) ? `${++n}. ${l.replace(/^(-|\*|\d+[.)])\s+/, '')}` : l)).join('\n');
};

function excelDate(iso: string) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return String((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(1899, 11, 30)) / 86_400_000);
}

/** Jira key → Requirement IDs of the dashboard's test cases that point at it (Defect IDs, or the Bugs tab's Jira link). */
function caseRequirements() {
  const rows = db.prepare(`
    SELECT t.requirement_ids AS req, t.defect_ids AS defects, j.issue_key AS jira FROM test_cases t
    LEFT JOIN bug_jira j ON j.test_case_id = t.id WHERE ${NOT_TRASHED('t.id')} AND (t.defect_ids != '' OR j.issue_key IS NOT NULL)`).all() as Record<string, any>[];
  const out = new Map<string, Set<string>>();
  for (const r of rows) {
    const reqs = String(r.req ?? '').split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
    const keys = new Set([...String(r.defects ?? '').matchAll(/[A-Z][A-Z0-9]+-\d+/g)].map((m) => m[0]).concat(r.jira ? [String(r.jira)] : []));
    for (const k of keys) for (const q of reqs) (out.get(k) ?? out.set(k, new Set()).get(k)!).add(q);
  }
  return out;
}

function rowValues(b: Bug, input: DefectTrackerInput, defaults: ReturnType<typeof planOf>['defaults'], fromCases: Map<string, Set<string>>) {
  const sec = sections(b.description);
  const raw = (k: string) => (sec[k] ?? '').trim();
  const env = plain(raw('environment'));
  // Module: the bug's Epic (e.g. "Settings & Access"), else the screen named in Test Environment.
  const screen = /^.+?\s+[-–/]\s+(.+?)\s*(\(|$)/i.exec(env.split('\n')[0])?.[1]?.trim() ?? '';
  const module = (/epic/i.test(b.parentType) && b.parentSummary) || screen;
  const host = /([a-z0-9-]+(\.[a-z0-9-]+)+\.[a-z]{2,})/i.exec(raw('environment'))?.[1] ?? '';
  const production = /\bprod(uction)?\b/i.test(env) && !/non-?prod|\b(dev|qa|sit|uat|staging)\b|-dev\b/i.test(env + ' ' + host);
  const images = [...b.description.matchAll(/!([^!\n|]+\.(?:png|jpe?g|gif|webp|mp4|mov))(?:\|[^!\n]*)?!/gi)].map((m) => m[1]);
  const evidence = plain(raw('evidence'));
  const figma = plain(raw('figma'));
  const details = [
    input.browser?.trim() && `Browser: ${input.browser.trim()}`, input.os?.trim() && `OS: ${input.os.trim()}`,
    host && `Build: Dev (${host})`, raw('data') && `Test Data: ${numbered(plain(raw('data'))).replace(/^\d+\.\s/gm, '')}`,
  ].filter(Boolean).join('\n');
  // Requirement ID: the user stories linked in Jira (the Epic parent is the module, not a requirement), plus the
  // Requirement IDs of the dashboard's test cases this bug was found by.
  const requirement = [...new Set([
    ...b.links.filter((l) => /story|sub-?task/i.test(l.type)).map((l) => l.key), /epic/i.test(b.parentType) ? '' : b.parent, ...(fromCases.get(b.key) ?? []),
  ].filter(Boolean))].join(', ');
  const status = input.statusMap?.[b.status] || defaults.statusMap[b.status] || defaultStatus(b.status, b.statusCategory);
  const description = plain(raw('description') || raw('intro') || b.description);
  return {
    A: b.key, B: b.summary, C: description, D: module, E: production ? 'Production' : 'Non-Production', F: details,
    G: plain(raw('prereq')), H: numbered(plain(raw('steps'))), I: plain(raw('expected')), J: plain(raw('actual')),
    K: input.severityMap?.[b.priority] || defaults.severityMap[b.priority] || 'Major',
    L: input.priorityMap?.[b.priority] || defaults.priorityMap[b.priority] || 'P2',
    M: b.assignee, N: requirement, O: status,
    P: [...images.map((i) => `Screenshot: ${i}`), evidence && !images.length ? evidence : '', figma && `Figma: ${figma}`, `Jira: ${b.url}`].filter(Boolean).join('\n'),
    Q: excelDate(b.created), R: /done|closed/i.test(status) || b.statusCategory === 'done' ? excelDate(b.resolved) : '',
  } as Record<string, string>;
}

// ---- workbook ----

const COLS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').concat(['AA', 'AB', 'AC']);
const WIDTH: Record<string, number> = { B: 31, C: 60, D: 19, F: 38, G: 22, H: 36, I: 31, J: 33, M: 22, P: 28 }; // template column widths, in characters
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const lineCount = (t: string, chars: number) => t.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / chars)), 0);
const clean = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '');

function cell(col: string, n: number, s: string | undefined, v: string, numeric: boolean) {
  const sa = s ? ` s="${s}"` : '';
  if (!v) return `<c r="${col}${n}"${sa}/>`;
  return numeric ? `<c r="${col}${n}"${sa}><v>${v}</v></c>` : `<c r="${col}${n}"${sa} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
}

export async function buildDefectTracker(input: DefectTrackerInput): Promise<{ buffer: Buffer; fileName: string; count: number }> {
  const tpl = template();
  const data = await bugsWithSprint();
  const plan = planOf(data);
  const { bugs } = data;
  const picked = (input.sprints ?? []).filter((s) => plan.sprints.some((p) => p.name === s));
  const chosen = bugs.filter((b) => !isCancelled(b) && (!picked.length || picked.includes(b.sprint)))
    .sort((a, b) => plan.sprints.findIndex((s) => s.name === a.sprint) - plan.sprints.findIndex((s) => s.name === b.sprint) || keyNum(a.key) - keyNum(b.key));

  const zip = await JSZip.loadAsync(fs.readFileSync(tpl.file));
  const trackerPath = await sheetPathOf(zip, 'Defect Tracker').catch(() => { throw new DefectTrackerError('The defect tracker template has no "Defect Tracker" sheet.'); });
  let xml = await zip.file(trackerPath)!.async('string');
  const rows = [...xml.matchAll(/<row r="(\d+)"([^>]*?)(?:\/>|>[\s\S]*?<\/row>)/g)];
  const header = rows.find((m) => m[1] === '1')?.[0];
  const sample = rows.find((m) => m[1] === '2')?.[0];
  if (!header || !sample) throw new DefectTrackerError('The "Defect Tracker" sheet of the template does not have the expected header and sample row.');
  const styles = stylesOf(sample);
  if (styles.get('Q')) styles.set('R', styles.get('Q')!); // Resolution Date: a date cell like Reported Date
  const blankStyle = styles.get('S');

  const fromCases = caseRequirements();
  const values = chosen.map((b) => rowValues(b, input, plan.defaults, fromCases));
  const out = [header];
  values.forEach((v, i) => {
    const n = i + 2;
    const ht = Math.max(15.75, Math.min(409, Math.max(...Object.entries(WIDTH).map(([c, w]) => lineCount(v[c] ?? '', w))) * 15 + 3));
    out.push(`<row r="${n}" ht="${ht}" customHeight="1">${COLS.map((c) => cell(c, n, styles.get(c) ?? blankStyle, v[c] ?? '', c === 'Q' || c === 'R')).join('')}</row>`);
  });
  const last = values.length + 1;
  const end = Math.max(1000, last + 50);
  for (let n = last + 1; n <= end; n++) out.push(`<row r="${n}" ht="15.75" customHeight="1"/>`);
  xml = xml
    .replace(/<sheetData>[\s\S]*<\/sheetData>/, () => `<sheetData>${out.join('')}</sheetData>`)
    .replace(/<dimension ref="[^"]*"\/>/, `<dimension ref="A1:AC${end}"/>`)
    .replace(/sqref="([A-Z]+)2:([A-Z]+)\d+"/g, `sqref="$12:$2${Math.max(last, 2)}"`); // dropdowns cover the data rows
  zip.file(trackerPath, xml);

  // Defect Summary: its COUNTIF formulas count the rows; their saved results are replaced and Excel recalculates on open.
  try {
    const sumPath = await sheetPathOf(zip, 'Defect Summary');
    const strings = [...((await zip.file('xl/sharedStrings.xml')?.async('string')) ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)]
      .map((m) => [...m[1].matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((t) => t[1]).join(''));
    let sum = await zip.file(sumPath)!.async('string');
    const label = (ref: string) => {
      const c = new RegExp(`<c r="${ref}"[^>]*?(t="s")?[^>]*>(?:<v>(\\d+)</v>|<is><t[^>]*>([^<]*)</t></is>)`).exec(sum);
      return c ? (c[2] !== undefined ? strings[Number(c[2])] ?? '' : c[3] ?? '') : '';
    };
    sum = sum.replace(/<f>COUNTIF\('Defect Tracker'!([A-Z]):\1,([A-Z]+\d+)\)<\/f><v>[^<]*<\/v>/g, (m, c, ref) => {
      if (!'OKL'.includes(c)) return m;
      const want = label(ref).trim();
      return `<f>COUNTIF('Defect Tracker'!${c}:${c},${ref})</f><v>${values.filter((v) => v[c] === want).length}</v>`;
    });
    zip.file(sumPath, sum);
  } catch { /* a template without the summary sheet still exports */ }
  const wb = await zip.file('xl/workbook.xml')!.async('string');
  zip.file('xl/workbook.xml', /<calcPr[^>]*fullCalcOnLoad/.test(wb) ? wb : wb.replace(/<calcPr\b/, '<calcPr fullCalcOnLoad="1"'));

  const sprintPart = picked.length ? clean(picked.map((s) => s.replace(/^[A-Z][A-Z0-9]*\s+(?=Sprint\b)/i, '')).join(', ')) : 'All sprints';
  const typed = clean(String(input.name ?? '').replace(/\.xlsx$/i, ''));
  const fileName = `${typed || `${project.projectName()} Defect Tracker - ${sprintPart} ${new Date().toISOString().slice(0, 10)}`}.xlsx`;
  return { buffer: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }), fileName, count: values.length };
}
