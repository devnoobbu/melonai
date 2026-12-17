import { db } from './db';
import { sprintLists } from './jira';
import { StoryError } from './stories';

// Sprints for the user stories. The sprint calendar (names and dates) comes from the Jira board, so every story change can
// be labelled with the sprint it was made in. Each story keeps a sprint trail, e.g. Sprint 1 -> Sprint 2 (carried over),
// set by hand or followed from the board: a sync only adds the board sprints a story was not on at the previous sync, so
// a story the tester keeps in Sprint 1 is not moved because its Jira issue still sits on Sprint 2 (the baseline).
// A story is matched to the board by its Jira key when it has one (e.g. SL-008 → PROJ-42), otherwise by its code in square
// brackets in the issue summary, e.g. "[TR-001] Customer Orders". An issue linked by key to a story is not also matched
// by its bracket code (PROJ-42 is titled "[SL-004] …", which in the dashboard is a different story).

type Row = Record<string, any>;
export interface SprintEntry { sprint: string; carried: boolean; from?: string; at: string; by: 'board' | 'hand' }

const now = () => new Date().toISOString();
const byStart = (a: { startDate: string }, b: { startDate: string }) => a.startDate.localeCompare(b.startDate);
const codesIn = (summary: string) => [...summary.matchAll(/\[([A-Z][A-Z0-9]*-\d+)\]/gi)].map((m) => m[1].toUpperCase());

export const trailOf = (row?: Row): SprintEntry[] => (row?.sprints ? JSON.parse(row.sprints) : []);
export const trailText = (t: SprintEntry[]) =>
  t.map((e) => e.sprint + (e.carried ? (e.from ? ` (carried over from ${e.from})` : ' (carried over)') : '')).join(' → ');

/** The board's sprints, oldest first. */
export function sprintCalendar() {
  return (db.prepare('SELECT name, state, start_date, end_date FROM sprints ORDER BY start_date, name').all() as Row[])
    .map((r) => ({ name: r.name as string, state: r.state as string, startDate: r.start_date as string, endDate: r.end_date as string }));
}

/** Labels timestamps with the sprint they fall in (null between or outside sprints). */
export function sprintLabeller() {
  const cal = sprintCalendar().filter((s) => s.startDate);
  return (iso?: string | null) => {
    if (!iso) return null;
    const t = Date.parse(iso);
    // The last sprint that started before the moment and had not ended yet (a sprint without an end date is still open).
    const s = [...cal].reverse().find((x) => Date.parse(x.startDate) <= t && (!x.endDate || t < Date.parse(x.endDate)));
    return s?.name ?? null;
  };
}

/** A sprint trail typed by hand: [{ sprint, carried? }] or names. Entries that did not change keep their time and origin. */
export function cleanTrail(input: unknown, old: SprintEntry[], at: string): SprintEntry[] {
  if (!Array.isArray(input)) throw new StoryError(400, 'sprints must be a list like [{ "sprint": "Sprint 1" }, { "sprint": "Sprint 2", "carried": true }]');
  const out: SprintEntry[] = [];
  for (const item of input as Row[]) {
    const sprint = String(typeof item === 'string' ? item : item?.sprint ?? '').trim();
    const carried = typeof item === 'object' && !!item?.carried;
    if (!sprint) continue;
    if (sprint.length > 60 || /[\n→]/.test(sprint)) throw new StoryError(400, `"${sprint.slice(0, 60)}" is not a sprint name`);
    if (out.some((e) => e.sprint === sprint)) throw new StoryError(400, `${sprint} is listed twice`);
    const prev = old.find((e) => e.sprint === sprint && e.carried === carried);
    out.push(prev ?? { sprint, carried, ...(carried && out.length ? { from: out[out.length - 1].sprint } : {}), at, by: 'hand' });
  }
  return out;
}

let last: { at: number; result: Row } | null = null;

/** Refresh the sprint calendar from the Jira board and add the board's new sprints to each story's trail. At most every
 *  15 minutes unless forced. */
export async function syncSprints(force = false) {
  if (!force && last && Date.now() - last.at < 15 * 60_000) return last.result;
  const lists = await sprintLists();
  if (!lists) throw new StoryError(409, 'The Jira board has no sprints (it is a Kanban board).');
  const at = now();
  const real = lists.groups.filter((g) => g.state !== 'backlog');
  const open = real.filter((g) => g.state !== 'closed').sort(byStart);
  const closed = real.filter((g) => g.state === 'closed').sort(byStart);
  const changed: string[] = [];

  db.exec('BEGIN');
  try {
    const up = db.prepare(`INSERT INTO sprints (name, state, start_date, end_date, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET state=excluded.state, start_date=excluded.start_date, end_date=excluded.end_date, updated_at=excluded.updated_at`);
    for (const g of real) up.run(g.name, g.state, g.startDate, g.endDate, at);
    const save = db.prepare('UPDATE user_stories SET sprints = ?, board_sprints = ? WHERE code = ?');
    const log = db.prepare('INSERT INTO user_story_changes (code, field, old_value, new_value, reason, at) VALUES (?, ?, ?, ?, ?, ?)');

    const rows = db.prepare('SELECT code, sprints, board_sprints, jira_key FROM user_stories').all() as Row[];
    const linked = new Set(rows.map((r) => r.jira_key as string).filter(Boolean));
    for (const row of rows) {
      const code = row.code as string;
      const jiraKey = (row.jira_key as string) || '';
      const matches = (i: { key: string; summary: string }) => (jiraKey ? i.key === jiraKey
        : !linked.has(i.key) && (i.key === code || codesIn(i.summary).includes(code))); // i.key === code: imported under its key
      const keysIn = (g: (typeof real)[number]) => g.issues.filter(matches).map((i) => i.key);
      const onBoard = open.filter((g) => keysIn(g).length);
      const seen: string[] | null = row.board_sprints == null ? null : JSON.parse(row.board_sprints);
      const old = trailOf(row);
      // First sync of a story: a trail already set by hand is the baseline; an empty one takes the board's sprints.
      const fresh = seen === null ? (old.length ? [] : onBoard) : onBoard.filter((g) => !seen.includes(g.name));
      let trail = old;
      for (const g of fresh) {
        if (trail.some((e) => e.sprint === g.name)) continue;
        const keys = keysIn(g);
        const from = [...closed].reverse().find((c) => c.issues.some((i) => keys.includes(i.key)))?.name;
        trail = [...trail, { sprint: g.name, carried: !!from, ...(from ? { from } : {}), at, by: 'board' }];
      }
      save.run(JSON.stringify(trail), JSON.stringify(onBoard.map((g) => g.name)), code);
      if (trail !== old) {
        log.run(code, 'Sprint', trailText(old) || null, trailText(trail), 'Followed the Jira board', at);
        changed.push(code);
      }
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }

  const result = { syncedAt: at, board: lists.boardName, sprints: sprintCalendar(), changed };
  last = { at: Date.now(), result };
  return result;
}
