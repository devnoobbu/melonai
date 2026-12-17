import { db } from './db';
import { recordCaseChange } from './history';

type Row = Record<string, any>;

/** Editable test case fields (DB column -> label shown in the dashboard and the history). */
export const CASE_FIELDS: Record<string, string> = {
  module: 'Module',
  feature: 'Feature / sub-module',
  name: 'Test case name',
  description: 'Description',
  preconditions: 'Pre-conditions',
  environment: 'Environment / platform / app version',
  test_data: 'Test data',
  steps: 'Test steps',
  expected: 'Expected result',
  priority: 'Priority',
  requirement_ids: 'Requirement IDs',
  defect_ids: 'Defect IDs',
  notes: 'Notes / comments',
};

export class CaseError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const clean = (fields: unknown) => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries((fields ?? {}) as Record<string, unknown>)) {
    if (!(k in CASE_FIELDS)) throw new CaseError(400, `Unknown field "${k}". Editable: ${Object.keys(CASE_FIELDS).join(', ')}`);
    out[k] = String(v ?? '').replace(/\r\n/g, '\n');
  }
  return out;
};

const quote = (s: string) => (s.trim() ? s.trim() : '(empty)');

/** Change some fields of a test case. Every change is written to the permanent case history with the old and new text. */
export function updateCase(id: string, fields: unknown, reason: unknown) {
  const cur = db.prepare('SELECT * FROM test_cases WHERE id = ?').get(id) as Row | undefined;
  if (!cur) throw new CaseError(404, `${id} not found`);
  const changes = Object.entries(clean(fields)).filter(([k, v]) => String(cur[k] ?? '') !== v);
  if (!changes.length) return { changed: [] as string[] };
  if (changes.some(([k, v]) => k === 'name' && !v.trim())) throw new CaseError(400, 'Test case name cannot be empty');

  const at = new Date().toISOString();
  db.prepare(`UPDATE test_cases SET ${changes.map(([k]) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .run(...changes.map(([, v]) => v), at, id);
  const why = String(reason ?? '').trim();
  const detail = [
    why && `Reason: ${why}`,
    ...changes.map(([k, v]) => `${CASE_FIELDS[k]}, before:\n${quote(String(cur[k] ?? ''))}\n${CASE_FIELDS[k]}, after:\n${quote(v)}`),
  ].filter(Boolean).join('\n\n');
  recordCaseChange(id, 'edited', changes.map(([k]) => CASE_FIELDS[k]).join(', '), detail, at);
  return { changed: changes.map(([k]) => k) };
}

/** Next free ID: one above the highest ever used (trashed cases keep their ID). */
export const nextCaseId = () => {
  const r = db.prepare(`SELECT MAX(CAST(SUBSTR(id, 4) AS INTEGER)) AS n FROM test_cases WHERE id GLOB 'TC-[0-9]*'`).get() as Row;
  return `TC-${String((r.n ?? 0) + 1).padStart(3, '0')}`; // a new project starts at TC-001
};

/** Add a test case written in the dashboard (or by the AI Terminal). */
export function createCase(fields: unknown, reason: unknown, wantedId?: unknown) {
  const f = clean(fields);
  if (!f.name?.trim()) throw new CaseError(400, 'Test case name is required');
  if (!f.module?.trim()) throw new CaseError(400, 'Module is required');
  const id = wantedId ? String(wantedId).trim().toUpperCase() : nextCaseId();
  if (!/^TC-\d+$/.test(id)) throw new CaseError(400, 'ID must look like TC-123');
  if (db.prepare('SELECT 1 FROM test_cases WHERE id = ?').get(id)) throw new CaseError(409, `${id} already exists`);

  const at = new Date().toISOString();
  const cols = Object.keys(CASE_FIELDS);
  db.prepare(`INSERT INTO test_cases (id, ${cols.join(', ')}, updated_at) VALUES (?, ${cols.map(() => '?').join(', ')}, ?)`)
    .run(id, ...cols.map((k) => f[k] ?? (k === 'priority' ? 'Medium' : '')), at);
  const why = String(reason ?? '').trim();
  recordCaseChange(id, 'created', '', why ? `Reason: ${why}` : '', at);
  return { id };
}
