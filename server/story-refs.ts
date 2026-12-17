import { db, LATEST_RUN } from './db';

type Row = Record<string, any>;

export interface StoryRef { code: string; ac: number | null }

const CODE = /^[A-Z][A-Z0-9]*-\d+$/i;
const AC = /^AC-?(\d+)$/i;

/**
 * Read a test case's Requirement IDs. Accepts story codes and acceptance criteria:
 *   "SL-002"            -> the story
 *   "SL-002/AC3"        -> AC3 of SL-002 (also "SL-002 AC3")
 *   "SL-002/AC3, AC4"   -> a bare AC belongs to the story named before it
 *   "SL-001/SL-002"     -> two stories, as before
 * Anything else that is not empty is kept as a code of its own, like before AC links existed.
 */
export function parseRefs(s: unknown): StoryRef[] {
  const out: StoryRef[] = [];
  let last: string | null = null;
  for (const token of String(s ?? '').split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean)) {
    let matched = false;
    for (const part of token.split(/[/\s]+/).filter(Boolean)) {
      const ac = AC.exec(part);
      if (ac && last) { out.push({ code: last, ac: Number(ac[1]) }); matched = true; }
      else if (!ac && CODE.test(part)) { last = part.toUpperCase(); out.push({ code: last, ac: null }); matched = true; }
    }
    if (!matched) { last = token; out.push({ code: token, ac: null }); }
  }
  return out;
}

// Older codes of each story (SL-007 -> PROJ-40) and the story each ticket story belongs to (PROJ-212 -> PROJ-28).
let names: { alias: Map<string, string>; parent: Map<string, string>; brd: Map<string, string[]> } | null = null;
const storyNames = () => {
  if (names) return names;
  const rows = db.prepare('SELECT code, aliases, parent_code, brd_code FROM user_stories').all() as Row[];
  names = {
    alias: new Map(rows.flatMap((r) => String(r.aliases).split(',').map((a) => a.trim()).filter(Boolean).map((a) => [a.toUpperCase(), r.code as string] as [string, string]))),
    parent: new Map(rows.filter((r) => r.parent_code).map((r) => [r.code as string, r.parent_code as string])),
    brd: new Map(rows.map((r) => [r.code as string, String(r.brd_code ?? '').split(',').map((c) => c.trim().toUpperCase()).filter(Boolean)])),
  };
  return names;
};
/** Call after changing a story's code, aliases or parent. */
export const forgetStoryNames = () => { names = null; };

/** The story row that has this older code, if any. */
export const aliasOf = (code: string) => storyNames().alias.get(code.toUpperCase());
/** The code cases are grouped under: the current key of an older code, and the parent of a ticket story. */
export const storyCodeOf = (code: string) => { const c = aliasOf(code) ?? code; return storyNames().parent.get(c) ?? c; };

/** The codes exactly as written in the Requirement IDs (the RTM matches these against the BRD codes of its workbook). */
export const rawCodesOf = (s: unknown) => [...new Set(parseRefs(s).map((r) => r.code))];
/** The BRD code(s) of a story (its Jira key or an older code), from the story itself or else the story it continues. */
export const brdCodesOf = (code: string) => {
  const { brd, parent } = storyNames();
  const c = aliasOf(code) ?? code.toUpperCase();
  const own = brd.get(c) ?? [];
  return own.length ? own : brd.get(parent.get(c) ?? '') ?? [];
};
export const codesOf =(s: unknown) => [...new Set(parseRefs(s).map((r) => storyCodeOf(r.code)))];

/** AC numbers of one story that a case's Requirement IDs point at. */
export const acsOf = (s: unknown, code: string) => [...new Set(parseRefs(s).filter((r) => storyCodeOf(r.code) === code && r.ac !== null).map((r) => r.ac!))];

/** The criteria of a story code, including the ones held by its ticket stories (rows with parent_code = code), by AC number. */
export function storyCriteria(code: string): { n: number; text: string }[] {
  const rows = db.prepare('SELECT criteria FROM user_stories WHERE code = ? OR parent_code = ?').all(code, code) as Row[];
  return rows.flatMap((r) => JSON.parse(r.criteria) as { n: number; text: string }[]).sort((a, b) => a.n - b.n);
}

/**
 * Every test case with its effective latest status (the tester's correction wins when it applies to the latest run).
 * A case that was never run but given a status by hand keeps it under run 0, as on the Test cases tab.
 */
export function latestCases(): Row[] {
  return db.prepare(`
    SELECT t.id, t.module, t.feature, t.name, t.priority, t.requirement_ids, t.updated_at,
           CASE WHEN o.run_id = COALESCE(r.run_id, 0) THEN o.status ELSE r.status END AS status,
           CASE WHEN o.run_id = COALESCE(r.run_id, 0) THEN o.comment ELSE r.error END AS note,
           r.run_id, COALESCE(u.started_at, CASE WHEN o.run_id = 0 AND r.run_id IS NULL THEN o.updated_at END) AS run_at
    FROM test_cases t
    LEFT JOIN results r ON r.test_case_id = t.id AND r.run_id = ${LATEST_RUN('t.id')}
    LEFT JOIN status_override o ON o.test_case_id = t.id
    LEFT JOIN runs u ON u.id = r.run_id
    WHERE t.id NOT IN (SELECT test_case_id FROM trashed_cases)
    ORDER BY CAST(SUBSTR(t.id, 4) AS INTEGER)`).all() as Row[];
}
