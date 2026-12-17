import { db } from './db';
import { storyList } from './report';
import { acsOf, aliasOf, codesOf, forgetStoryNames, latestCases, parseRefs } from './story-refs';
import { cleanTrail, sprintLabeller, trailOf, trailText } from './sprints';

// User stories the tester writes down here instead of reading them from Jira: the story, numbered acceptance criteria,
// scope and notes. There is one story per Jira ticket, keyed by the ticket (PROJ-40); brd_code holds the code in the ticket's
// title. Test cases link to a story (and to single criteria) through their Requirement IDs, e.g. "PROJ-40/AC3" or an older
// code of the story ("SL-007/AC3").
// Reference material only: the AI Terminal looks a story up when asked (ai-terminal/tools/user-story.cjs).

type Row = Record<string, any>;
export const STORY_STATUSES = ['Draft', 'Confirmed', 'Changed', 'Dropped'] as const;
const TEXT_FIELDS = { story: 'Story', in_scope: 'In scope', out_scope: 'Out of scope', notes: 'Notes / open questions', source: 'Source', status: 'Status', jira_key: 'Jira key', parent_code: 'Part of story', brd_code: 'BRD code', aliases: 'Older codes' } as const;
type TextField = keyof typeof TEXT_FIELDS;

interface Criterion { n: number; text: string; added_at: string; changed_at: string | null }

export class StoryError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const now = () => new Date().toISOString();
const bucket = (s: string | null) => (s === 'Passed' ? 'passed' : s === 'Failed' ? 'failed' : s === 'Blocked' || s === 'Skipped' ? 'blocked' : 'notRun');
const titleOf = (code: string) => ((db.prepare('SELECT title FROM story_titles WHERE code = ?').get(code) as Row | undefined)?.title as string) ?? '';
const rowOf = (code: string) => db.prepare('SELECT * FROM user_stories WHERE code = ?').get(code) as Row | undefined;
const criteriaOf = (row?: Row): Criterion[] => (row ? JSON.parse(row.criteria) : []);
const ticketRows = (code: string) => db.prepare('SELECT * FROM user_stories WHERE parent_code = ?').all(code) as Row[];
const codeList = (s: string) => [...new Set(s.split(/[,;\s]+/).filter(Boolean).map((c) => c.toUpperCase()))].join(', ');

/**
 * Which row holds each AC number of a story code: the story itself or one of its ticket stories. A case linked to the code
 * belongs to every row holding one of its ACs; a case without ACs (or with ACs no ticket holds) belongs to the story itself.
 */
function caseRows(base: string, tickets: Row[]) {
  const owner = new Map<number, string>();
  for (const t of tickets) for (const a of criteriaOf(t)) owner.set(a.n, t.code as string);
  return (requirementIds: unknown) => {
    const acs = acsOf(requirementIds, base);
    const rows = new Set(acs.map((n) => owner.get(n) ?? base));
    // A case that names the ticket itself ("PROJ-212") belongs to that ticket.
    for (const r of parseRefs(requirementIds)) if (r.ac === null && tickets.some((t) => t.code === r.code)) rows.add(r.code);
    if (!rows.size) rows.add(base);
    return rows;
  };
}

/** Every story code: the ones written here and the ones test cases already use, with counts and AC coverage. Ticket
 *  stories (parent_code set) are listed right after their story and show its code. */
export function listStories() {
  const summaries = new Map(storyList().map((s) => [s.code, s]));
  const rows = new Map((db.prepare('SELECT * FROM user_stories').all() as Row[]).map((r) => [r.code as string, r]));
  const all = latestCases();
  const sortKey = (code: string) => (rows.get(code)?.parent_code as string) || code;
  const codes = [...new Set([...summaries.keys(), ...rows.keys()])].sort((a, b) =>
    sortKey(a).localeCompare(sortKey(b), undefined, { numeric: true }) || (sortKey(a) === a ? -1 : sortKey(b) === b ? 1 : a.localeCompare(b, undefined, { numeric: true })));
  const tickets = [...rows.values()].filter((r) => r.parent_code);
  return codes.map((code) => {
    const row = rows.get(code);
    const parentCode = (row?.parent_code as string) || '';
    const base = parentCode || code;
    const acs = criteriaOf(row).map((a) => a.n);
    const mine = tickets.filter((t) => t.parent_code === base);
    // Cases of this row: all cases of the code, or (when the code has ticket stories) only the ones whose ACs this row holds.
    const belongs = mine.length ? caseRows(base, mine) : null;
    const cases = all.filter((c) => codesOf(c.requirement_ids).includes(base) && (!belongs || belongs(c.requirement_ids).has(code)));
    const linked = new Set(cases.flatMap((c) => acsOf(c.requirement_ids, base)));
    const s = summaries.get(code);
    const counts = belongs || parentCode
      ? { modules: [...new Set(cases.map((c) => c.module as string))], total: cases.length, ...Object.fromEntries((['passed', 'failed', 'blocked', 'notRun'] as const).map((b) => [b, cases.filter((c) => bucket(c.status) === b).length])) }
      : { modules: s?.modules ?? [], total: s?.total ?? 0, passed: s?.passed ?? 0, failed: s?.failed ?? 0, blocked: s?.blocked ?? 0, notRun: s?.notRun ?? 0 };
    return {
      code, parentCode, title: s?.title ?? titleOf(code), written: !!row, status: (row?.status as string) ?? null, updatedAt: (row?.updated_at as string) ?? null,
      ...counts, acTotal: acs.length, acCovered: acs.filter((n) => linked.has(n)).length, sprints: trailOf(row), jiraKey: (row?.jira_key as string) ?? '',
      brdCode: (row?.brd_code as string) ?? '', aliases: (row?.aliases as string) ?? '', caseIds: cases.map((c) => c.id as string),
    };
  });
}

/** One story with its criteria, the cases linked to each criterion, coverage gaps and the change history. */
export function getStory(rawCode: string) {
  const code = resolveCode(rawCode);
  const row = rowOf(code);
  const parentCode = (row?.parent_code as string) || '';
  const base = parentCode || code; // the code test cases use in their Requirement IDs
  const criteria = criteriaOf(row);
  const known = new Set(criteria.map((a) => a.n));
  const tickets = ticketRows(base);
  const group = new Set([...criteriaOf(rowOf(base)), ...tickets.flatMap(criteriaOf)].map((a) => a.n));
  const belongs = tickets.length ? caseRows(base, tickets) : null;
  const cases = latestCases().filter((c) => codesOf(c.requirement_ids).includes(base) && (!belongs || belongs(c.requirement_ids).has(code))).map((c) => {
    const acs = acsOf(c.requirement_ids, base);
    return {
      id: c.id as string, name: c.name as string, module: c.module as string, status: (c.status as string) ?? null, result: bucket(c.status),
      updatedAt: (c.updated_at as string) ?? null, acs: acs.filter((n) => known.has(n)), unknownAcs: acs.filter((n) => !group.has(n)),
    };
  });
  if (!row && !cases.length && !titleOf(code)) throw new StoryError(404, `No user story ${code}`);
  const sprintOf = sprintLabeller();
  const storyKeys = [code, ...String(row?.aliases ?? '').split(',').map((a) => a.trim()).filter(Boolean)];
  return {
    code, parentCode, title: titleOf(code), written: !!row,
    // The ticket stories of this story (or the other ones of its parent), e.g. PROJ-212 of TR-003.
    tickets: tickets.filter((t) => t.code !== code).map((t) => ({ code: t.code as string, jiraKey: t.jira_key as string, title: titleOf(t.code) })),
    story: row?.story ?? '', in_scope: row?.in_scope ?? '', out_scope: row?.out_scope ?? '', notes: row?.notes ?? '', source: row?.source ?? '',
    status: row?.status ?? 'Draft', createdAt: row?.created_at ?? null, updatedAt: row?.updated_at ?? null, sprints: trailOf(row), jira_key: row?.jira_key ?? '',
    brd_code: row?.brd_code ?? '', aliases: row?.aliases ?? '',
    criteria: criteria.map((a) => ({
      n: a.n, text: a.text, addedAt: a.added_at, changedAt: a.changed_at, addedSprint: sprintOf(a.added_at), changedSprint: sprintOf(a.changed_at),
      // A case last edited before this criterion was reworded may test the old wording.
      cases: cases.filter((c) => c.acs.includes(a.n)).map((c) => ({ id: c.id, name: c.name, status: c.status, result: c.result, stale: !!a.changed_at && (c.updatedAt ?? '') < a.changed_at })),
    })),
    uncovered: criteria.filter((a) => !cases.some((c) => c.acs.includes(a.n))).map((a) => a.n),
    cases,
    // sprint = the sprint the change was made in (from the board's sprint dates).
    // Includes the changes made while the story still had an older code.
    history: (db.prepare(`SELECT field, old_value, new_value, reason, at FROM user_story_changes WHERE code IN (${storyKeys.map(() => '?').join(', ')}) ORDER BY id DESC`).all(...storyKeys) as Row[])
      .map((h) => ({ ...h, sprint: sprintOf(h.at as string) })),
  };
}

const cleanCode = (raw: string) => {
  const code = raw.trim();
  if (!code || code.length > 40 || /[,;/\n]/.test(code)) throw new StoryError(400, 'Story code must be a short ID like SL-007 (no commas or slashes)');
  return /^[A-Z][A-Z0-9]*-\d+$/i.test(code) ? code.toUpperCase() : code;
};
/** The story's current key: an older code (SL-007) finds its row (PROJ-40). */
const resolveCode = (raw: string) => { const code = cleanCode(raw); return rowOf(code) ? code : aliasOf(code) ?? code; };

/**
 * Delete the written story (story, criteria, scope, notes). Test cases keep their Requirement IDs and the title stays.
 * The full text is kept in the permanent history, so nothing is lost.
 */
export function deleteStory(rawCode: string, reason: string) {
  const code = resolveCode(rawCode);
  const row = rowOf(code);
  if (!row) throw new StoryError(404, `${code} has no written story to delete`);
  const tickets = ticketRows(code);
  if (tickets.length) throw new StoryError(409, `${code} has ticket stories (${tickets.map((t) => t.code).join(', ')}): delete those first`);
  const snapshot = JSON.stringify({ story: row.story, criteria: criteriaOf(row), in_scope: row.in_scope, out_scope: row.out_scope, notes: row.notes, source: row.source, status: row.status, jira_key: row.jira_key, parent_code: row.parent_code, brd_code: row.brd_code, aliases: row.aliases });
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM user_stories WHERE code = ?').run(code);
    db.prepare('INSERT INTO user_story_changes (code, field, old_value, new_value, reason, at) VALUES (?, ?, ?, ?, ?, ?)').run(code, 'deleted', snapshot, null, reason.trim(), now());
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  forgetStoryNames();
  return { code };
}

/**
 * Move a written story to a new key, e.g. its Jira ticket: SL-007 -> PROJ-40. The text, criteria, sprints and history stay with
 * it and the old code becomes an alias, so test cases linked to "SL-007/AC3" need no change.
 */
export function renameStory(rawCode: string, rawTo: string, reason: string) {
  const code = cleanCode(rawCode);
  const to = cleanCode(rawTo);
  const row = rowOf(code);
  if (!row) throw new StoryError(404, `${code} has no written story to move`);
  if (rowOf(to)) throw new StoryError(409, `${to} already exists`);
  if (aliasOf(to) && aliasOf(to) !== code) throw new StoryError(409, `${to} is an older code of ${aliasOf(to)}`);
  const aliases = codeList([code, ...String(row.aliases).split(',')].join(',')).split(', ').filter((a) => a !== to).join(', ');
  const at = now();
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE user_stories SET code = ?, aliases = ?, updated_at = ? WHERE code = ?').run(to, aliases, at, code);
    db.prepare('UPDATE user_stories SET parent_code = ? WHERE parent_code = ?').run(to, code);
    db.prepare(`INSERT INTO story_titles (code, title, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(code) DO UPDATE SET title=excluded.title, updated_at=excluded.updated_at`).run(to, titleOf(code), at);
    db.prepare('INSERT INTO user_story_changes (code, field, old_value, new_value, reason, at) VALUES (?, ?, ?, ?, ?, ?)').run(to, 'Story ID', code, to, reason.trim(), at);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  forgetStoryNames();
  return { code: to, aliases };
}

/**
 * Create or edit a story. body.fields: any of title, story, criteria ([{ n?, text }], n left out = new criterion),
 * in_scope, out_scope, notes, source, status, jira_key, brd_code, aliases. Criteria left out of the list are removed; their numbers are not reused.
 * create: true refuses an existing code. Every change is recorded in user_story_changes with the old and new text.
 */
export function saveStory(rawCode: string, body: Row, create = false) {
  const code = resolveCode(rawCode);
  const f = (body?.fields ?? {}) as Row;
  const reason = String(body?.reason ?? '').trim();
  const row = rowOf(code);
  if (create && row) throw new StoryError(409, `${code} already exists`);
  for (const k of Object.keys(f)) if (!(k in TEXT_FIELDS) && !['title', 'criteria', 'sprints'].includes(k)) throw new StoryError(400, `Unknown field "${k}"`);
  if (f.status !== undefined && !(STORY_STATUSES as readonly string[]).includes(f.status)) throw new StoryError(400, `Status must be one of ${STORY_STATUSES.join(', ')}`);

  const at = now();
  const changes: [string, string | null, string | null][] = [];
  if (!row) changes.push(['created', null, code]);

  if (f.title !== undefined) {
    const old = titleOf(code), next = String(f.title).trim();
    if (old !== next) {
      changes.push(['Title', old || null, next || null]);
      db.prepare(`INSERT INTO story_titles (code, title, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(code) DO UPDATE SET title=excluded.title, updated_at=excluded.updated_at`).run(code, next, at);
    }
  }

  const values: Record<TextField, string> = { story: '', in_scope: '', out_scope: '', notes: '', source: '', status: 'Draft', jira_key: '', parent_code: '', brd_code: '', aliases: '', ...(row ?? {}) } as any;
  const oldJiraKey = values.jira_key ?? '';
  for (const k of Object.keys(TEXT_FIELDS) as TextField[]) {
    if (f[k] === undefined) continue;
    let next = String(f[k]).replace(/\r\n/g, '\n').trim();
    if (k === 'jira_key') {
      next = next.toUpperCase();
      if (next && !/^[A-Z][A-Z0-9]*-\d+$/.test(next)) throw new StoryError(400, 'Jira key must be an issue key like PROJ-42 (or empty)');
    }
    if (k === 'brd_code') next = codeList(next);
    if (k === 'aliases') {
      next = codeList(next);
      for (const a of next ? next.split(', ') : []) {
        if (a === code || rowOf(a)) throw new StoryError(400, `${a} is a story of its own, so it cannot be an older code of ${code}`);
        if (aliasOf(a) && aliasOf(a) !== code) throw new StoryError(400, `${a} is already an older code of ${aliasOf(a)}`);
      }
    }
    if (k === 'parent_code') next = next ? resolveCode(next) : '';
    if (k === 'parent_code' && next !== (values.parent_code ?? '')) {
      const parent = next ? rowOf(next) : undefined;
      if (next === code) throw new StoryError(400, 'A story cannot be part of itself');
      if (next && !parent) throw new StoryError(400, `${next} has no written story to be part of`);
      if (parent?.parent_code) throw new StoryError(400, `${next} is itself part of ${parent.parent_code}: use ${parent.parent_code}`);
      if (ticketRows(code).length) throw new StoryError(400, `${code} has ticket stories of its own, so it cannot be part of another story`);
      // Its AC numbers would clash with the ones of the new parent.
      if (criteriaOf(row).length) throw new StoryError(400, `${code} already has acceptance criteria: only a story without criteria can be made part of another story`);
    }
    if (next !== (values[k] ?? '')) { changes.push([TEXT_FIELDS[k], values[k] || null, next || null]); values[k] = next; }
  }

  // A ticket story numbers its criteria with its parent's counter, so AC numbers stay unique within the story code; a
  // criterion of the parent or of another ticket of it can be moved here by giving its number.
  const counter = values.parent_code ? rowOf(values.parent_code)! : row;
  const base = values.parent_code || code;
  const siblings = [rowOf(base), ...ticketRows(base)].filter((r): r is Row => !!r && r.code !== code);
  const moved = new Map<string, Criterion[]>(); // row code -> its criteria after the move
  let criteria = criteriaOf(row);
  let nextAc = (counter?.next_ac as number) ?? 1;
  if (Array.isArray(f.criteria)) {
    const old = new Map(criteria.map((a) => [a.n, a]));
    const out: Criterion[] = [];
    for (const item of f.criteria as Row[]) {
      const text = String(item?.text ?? '').replace(/\r\n/g, '\n').trim();
      if (!text) continue;
      const prev = old.get(Number(item?.n));
      const from = !prev && item?.n !== undefined ? siblings.find((r) => criteriaOf(r).some((a) => a.n === Number(item.n))) : undefined;
      if (prev && !out.some((a) => a.n === prev.n)) {
        if (prev.text !== text) changes.push([`AC${prev.n}`, prev.text, text]);
        out.push({ ...prev, text, changed_at: prev.text !== text ? at : prev.changed_at });
      } else if (from && !out.some((a) => a.n === Number(item.n))) {
        const n = Number(item.n);
        const was = (moved.get(from.code) ?? criteriaOf(from)).find((a) => a.n === n)!;
        moved.set(from.code, (moved.get(from.code) ?? criteriaOf(from)).filter((a) => a.n !== n));
        changes.push([`AC${n}`, null, text]);
        out.push({ ...was, text, changed_at: was.text !== text ? at : was.changed_at });
      } else {
        const n = nextAc++;
        changes.push([`AC${n}`, null, text]);
        out.push({ n, text, added_at: at, changed_at: null });
      }
    }
    for (const a of criteria) if (!out.some((x) => x.n === a.n)) changes.push([`AC${a.n}`, a.text, null]);
    criteria = out;
  }

  // The sprint trail, e.g. [{ sprint: 'Sprint 1' }, { sprint: 'Sprint 2', carried: true }] (see server/sprints.ts).
  let sprints = trailOf(row);
  if (f.sprints !== undefined) {
    const next = cleanTrail(f.sprints, sprints, at);
    if (trailText(next) !== trailText(sprints)) changes.push(['Sprint', trailText(sprints) || null, trailText(next) || null]);
    sprints = next;
  }

  if (!changes.length) return { code, changed: [] as string[] };
  const log = db.prepare('INSERT INTO user_story_changes (code, field, old_value, new_value, reason, at) VALUES (?, ?, ?, ?, ?, ?)');
  const ownNextAc = values.parent_code ? ((row?.next_ac as number) ?? 1) : nextAc;
  db.exec('BEGIN');
  try {
    if (row) {
      db.prepare(`UPDATE user_stories SET story=?, criteria=?, next_ac=?, in_scope=?, out_scope=?, notes=?, source=?, status=?, sprints=?, jira_key=?, parent_code=?, brd_code=?, aliases=?, updated_at=? WHERE code=?`)
        .run(values.story, JSON.stringify(criteria), ownNextAc, values.in_scope, values.out_scope, values.notes, values.source, values.status, JSON.stringify(sprints), values.jira_key, values.parent_code, values.brd_code, values.aliases, at, code);
      // A new Jira link: the next sprint sync takes the issue's current sprints as the baseline instead of adding them to
      // the trail, so linking a finished story to its ticket does not mark it as carried into today's sprint.
      if (values.jira_key !== oldJiraKey) db.prepare('UPDATE user_stories SET board_sprints = NULL WHERE code = ?').run(code);
    } else {
      db.prepare(`INSERT INTO user_stories (code, story, criteria, next_ac, in_scope, out_scope, notes, source, status, sprints, jira_key, parent_code, brd_code, aliases, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(code, values.story, JSON.stringify(criteria), ownNextAc, values.in_scope, values.out_scope, values.notes, values.source, values.status, JSON.stringify(sprints), values.jira_key, values.parent_code, values.brd_code, values.aliases, at, at);
    }
    if (values.parent_code) db.prepare('UPDATE user_stories SET next_ac = MAX(next_ac, ?) WHERE code = ?').run(nextAc, values.parent_code);
    for (const [from, list] of moved) {
      const gone = criteriaOf(rowOf(from)).filter((a) => !list.some((x) => x.n === a.n));
      db.prepare('UPDATE user_stories SET criteria = ?, updated_at = ? WHERE code = ?').run(JSON.stringify(list), at, from);
      for (const a of gone) log.run(from, `AC${a.n}`, a.text, null, `${reason ? `${reason} ` : ''}(moved to ${code})`.trim(), at);
    }
    for (const [field, o, n] of changes) log.run(code, field, o, n, reason, at);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  forgetStoryNames();
  return { code, changed: changes.map((c) => c[0]) };
}
