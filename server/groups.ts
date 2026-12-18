import { db, NOT_TRASHED, onOpen } from './db';
import { recordNote } from './history';

// Groups (tags) of test cases, e.g. "Sprint 1". A case can be in any number of groups. The export can be limited to one or
// more groups, and its default file name comes from their names. Deleting a group only removes the grouping, never a case.
// Every project gets these once; after that they are ordinary groups (a renamed or deleted one does not come back).
const PREMADE = ['Regression', 'Happy Path', 'Performance', 'Security', 'Edge'];
onOpen(() => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS case_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS case_group_members (
    group_id INTEGER NOT NULL, test_case_id TEXT NOT NULL, added_at TEXT NOT NULL, PRIMARY KEY (group_id, test_case_id)
  );
  `);
  if (db.prepare("SELECT 1 FROM meta WHERE key = 'premade_groups'").get()) return;
  const now = new Date().toISOString();
  const add = db.prepare('INSERT OR IGNORE INTO case_groups (name, created_at) VALUES (?, ?)'); // ignore: the project already has that name
  for (const name of PREMADE) add.run(name, now);
  db.prepare("INSERT INTO meta (key, value) VALUES ('premade_groups', ?)").run(now);
});

export class GroupError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export interface Group { id: number; name: string; created_at: string; count: number }

export function listGroups(): Group[] {
  return db.prepare(`
    SELECT g.id, g.name, g.created_at,
      (SELECT COUNT(*) FROM case_group_members m WHERE m.group_id = g.id AND ${NOT_TRASHED('m.test_case_id')}) AS count
    FROM case_groups g ORDER BY g.name COLLATE NOCASE`).all() as unknown as Group[];
}

const cleanName = (v: unknown) => {
  const name = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (!name) throw new GroupError('A group name is required');
  if (name.length > 80) throw new GroupError('The group name is too long (80 characters max)');
  return name;
};
const groupById = (id: number) => {
  const g = db.prepare('SELECT id, name FROM case_groups WHERE id = ?').get(id) as { id: number; name: string } | undefined;
  if (!g) throw new GroupError('Group not found', 404);
  return g;
};
const nameTaken = (name: string, exceptId = 0) => !!db.prepare('SELECT 1 FROM case_groups WHERE name = ? AND id <> ?').get(name, exceptId);

export function createGroup(body: any) {
  const name = cleanName(body?.name);
  if (nameTaken(name)) throw new GroupError(`A group named "${name}" already exists`, 409);
  const r = db.prepare('INSERT INTO case_groups (name, created_at) VALUES (?, ?)').run(name, new Date().toISOString());
  return { id: Number(r.lastInsertRowid), name };
}

export function renameGroup(id: number, body: any) {
  groupById(id);
  const name = cleanName(body?.name);
  if (nameTaken(name, id)) throw new GroupError(`A group named "${name}" already exists`, 409);
  db.prepare('UPDATE case_groups SET name = ? WHERE id = ?').run(name, id);
  return { id, name };
}

export function deleteGroup(id: number) {
  groupById(id);
  db.prepare('DELETE FROM case_group_members WHERE group_id = ?').run(id);
  db.prepare('DELETE FROM case_groups WHERE id = ?').run(id);
  return { ok: true };
}

/** Add (or remove) many cases to (from) many groups at once. body: { ids: string[], groupIds: number[], remove?: boolean } */
export function assignGroups(body: any) {
  const ids: string[] = Array.isArray(body?.ids) ? body.ids.map(String) : [];
  const groups = (Array.isArray(body?.groupIds) ? (body.groupIds as unknown[]).map(Number) : []).map(groupById);
  if (!ids.length || !groups.length) throw new GroupError('Pick at least one test case and one group');
  const remove = !!body?.remove;
  const known = db.prepare('SELECT 1 FROM test_cases WHERE id = ?');
  const add = db.prepare('INSERT OR IGNORE INTO case_group_members (group_id, test_case_id, added_at) VALUES (?, ?, ?)');
  const del = db.prepare('DELETE FROM case_group_members WHERE group_id = ? AND test_case_id = ?');
  const now = new Date().toISOString();
  let changed = 0;
  for (const id of ids) {
    if (!known.get(id)) continue;
    const names = groups.filter((g) => (remove ? del.run(g.id, id) : add.run(g.id, id, now)).changes).map((g) => `"${g.name}"`);
    if (!names.length) continue;
    changed++;
    recordNote(id, `${remove ? 'Removed from' : 'Added to'} group ${names.join(', ')}`);
  }
  return { changed };
}

/** Group ids of every case, for the test case list. */
export function groupIdsByCase(): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const r of db.prepare('SELECT test_case_id, group_id FROM case_group_members ORDER BY group_id').all() as { test_case_id: string; group_id: number }[]) {
    out.set(r.test_case_id, [...(out.get(r.test_case_id) ?? []), r.group_id]);
  }
  return out;
}

/** The groups to export (unknown ids are an error, so a stale link does not silently export everything). */
export function groupsForExport(ids: number[]) {
  return ids.map(groupById);
}

/** "Sprint 1", "Sprint 1 and Sprint 2", "Sprint 1, Sprint 2 and Sprint 3". */
export const joinNames = (names: string[]) =>
  names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
