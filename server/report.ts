import { db } from './db';
import { chat, clip } from './ai';
import { describeFailure } from './failure-text';
import { codesOf, acsOf, latestCases, storyCodeOf, storyCriteria } from './story-refs';

type Row = Record<string, any>;

export interface StorySummary {
  code: string; title: string; modules: string[]; total: number;
  passed: number; failed: number; blocked: number; notRun: number;
}

const cases = latestCases;

const bucket = (s: string | null) => (s === 'Passed' ? 'passed' : s === 'Failed' ? 'failed' : s === 'Blocked' || s === 'Skipped' ? 'blocked' : 'notRun');

export function storyList(): StorySummary[] {
  const titles = new Map((db.prepare('SELECT code, title FROM story_titles').all() as Row[]).map((r) => [r.code, r.title as string]));
  const map = new Map<string, StorySummary>();
  for (const c of cases()) {
    for (const code of codesOf(c.requirement_ids)) {
      const s = map.get(code) ?? { code, title: titles.get(code) ?? '', modules: [], total: 0, passed: 0, failed: 0, blocked: 0, notRun: 0 };
      s.total++; s[bucket(c.status)]++;
      if (!s.modules.includes(c.module)) s.modules.push(c.module);
      map.set(code, s);
    }
  }
  return [...map.values()].sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }));
}

export function saveStoryTitle(code: string, title: string) {
  const old = ((db.prepare('SELECT title FROM story_titles WHERE code = ?').get(code) as Row | undefined)?.title as string) ?? '';
  if (old !== title.trim()) {
    db.prepare(`INSERT INTO user_story_changes (code, field, old_value, new_value, reason, at) VALUES (?, 'Title', ?, ?, 'Edited in QA Updates', ?)`)
      .run(code, old || null, title.trim() || null, new Date().toISOString());
  }
  db.prepare(`INSERT INTO story_titles (code, title, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET title=excluded.title, updated_at=excluded.updated_at`).run(code, title.trim(), new Date().toISOString());
}

interface Facts {
  code: string; title: string; modules: string[]; counts: StorySummary;
  executedInWindow: { id: string; name: string; module: string; result: string; at: string }[];
  events: { id: string; type: string; kind: string | null; from: string | null; to: string | null; detail: string; at: string }[];
  openBugs: { id: string; name: string; summary: string; reopened: number; ticketFiled: boolean }[];
  openBlockers: { id: string; name: string; reason: string }[];
  criteria: { total: number; covered: number; missing: number[] } | null; // acceptance criteria from the User stories page
}

function storyFacts(code: string, from: string, to: string, all: Row[], summary: StorySummary): Facts {
  const mine = all.filter((c) => codesOf(c.requirement_ids).includes(code));
  const ids = new Set(mine.map((c) => c.id));
  const name = new Map(mine.map((c) => [c.id, c.name as string]));
  const currentStatus = new Map(mine.map((c) => [c.id, c.status as string | null]));

  const executed = (db.prepare(`
    SELECT r.test_case_id AS id, r.status, u.started_at AS at FROM results r JOIN runs u ON u.id = r.run_id
    WHERE u.track = 'sit' AND u.started_at >= ? AND u.started_at < ? AND r.status IN ('Passed','Failed','Blocked','Skipped')
    ORDER BY u.started_at`).all(from, to) as Row[]).filter((r) => ids.has(r.id));
  const lastInWindow = new Map<string, Row>(); // last result of each case inside the window
  for (const r of executed) lastInWindow.set(r.id, r);

  const events = (db.prepare('SELECT * FROM case_events WHERE at >= ? AND at < ? ORDER BY id').all(from, to) as Row[])
    .filter((e) => ids.has(e.test_case_id));
  const open = (db.prepare("SELECT * FROM case_issues WHERE status = 'Open'").all() as Row[]).filter((i) => ids.has(i.test_case_id));

  const acs = storyCriteria(code).map((a) => a.n);
  const linked = new Set(mine.flatMap((c) => acsOf(c.requirement_ids, code)));

  return {
    criteria: acs.length && linked.size ? { total: acs.length, covered: acs.filter((n) => linked.has(n)).length, missing: acs.filter((n) => !linked.has(n)) } : null,
    code, title: summary.title, modules: [...new Set(mine.map((c) => c.module as string))], counts: summary,
    executedInWindow: [...lastInWindow.values()].map((r) => ({
      id: r.id, name: name.get(r.id) ?? '', module: mine.find((c) => c.id === r.id)?.module ?? '',
      result: bucket(currentStatus.get(r.id) ?? r.status) === 'blocked' ? 'Blocked' : currentStatus.get(r.id) ?? r.status, at: r.at,
    })),
    events: events.map((e) => ({ id: e.test_case_id, type: e.type, kind: e.kind, from: e.from_status, to: e.to_status, detail: clip(e.detail, 200).replace(/\s+/g, ' '), at: e.at })),
    openBugs: open.filter((i) => i.kind === 'Bug' && currentStatus.get(i.test_case_id) === 'Failed').map((i) => ({
      id: i.test_case_id, name: name.get(i.test_case_id) ?? '', summary: describeFailure(i.summary).observed, reopened: i.reopen_count, ticketFiled: !!i.filed_at,
    })),
    openBlockers: open.filter((i) => i.kind === 'Blocked' && bucket(currentStatus.get(i.test_case_id) ?? null) === 'blocked').map((i) => ({
      id: i.test_case_id, name: name.get(i.test_case_id) ?? '', reason: clip(i.summary, 200).replace(/\s+/g, ' '),
    })),
  };
}

const one = (s: unknown, n = 240) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n).replace(/\s+\S*$/, '') + '…' : t;
};


type Group = { title: string; ids: string[] };
type Groups = { bugs: Group[]; blockers: Group[] };

// A failure message that came out empty (e.g. `shows ""`) tells the reader nothing.
const bugText = (b: Facts['openBugs'][number]) => (/""/.test(b.summary) || !b.summary.trim() ? 'failed - failure message not captured, see the test case' : one(b.summary));

/** Counts are always computed here. `groups` (from the AI) only changes how the bugs/blockers are laid out. */
function storyText(f: Facts, groups?: Groups) {
  const c = f.counts;
  const lines = [
    `${f.code}${f.title ? ' - ' + f.title : ''} (${f.modules.join(', ')})`,
    `Total ${c.total} | Passed ${c.passed} | Failed ${c.failed} | Blocked ${c.blocked} | Not executed ${c.notRun}`,
  ];
  const g = (s: string) => f.executedInWindow.filter((e) => e.result === s).length;
  if (f.criteria) lines.push(`Acceptance criteria with test cases: ${f.criteria.covered}/${f.criteria.total}${f.criteria.missing.length ? ` (no case yet: ${f.criteria.missing.map((n) => 'AC' + n).join(', ')})` : ''}`);
  if (f.executedInWindow.length) lines.push(`Executed in this period: ${f.executedInWindow.length} (${g('Passed')} passed, ${g('Failed')} failed, ${g('Blocked')} blocked)`);
  const noTicket = f.openBugs.filter((b) => !b.ticketFiled).map((b) => b.id);
  if (f.openBugs.length) {
    lines.push('', `Bugs (${f.openBugs.length}):`);
    if (groups) lines.push(...groups.bugs.map((x) => `- ${x.title} (${x.ids.join(', ')})`));
    else lines.push(...f.openBugs.map((b) => `- ${b.id} ${b.name}: ${bugText(b)}`));
    if (noTicket.length) lines.push(`Ticket not yet filed: ${noTicket.join(', ')}`);
  }
  if (f.openBlockers.length) {
    lines.push('', `Blockers (${f.openBlockers.length}):`);
    if (groups) lines.push(...groups.blockers.map((x) => `- ${x.title} (${x.ids.join(', ')})`));
    else lines.push(...f.openBlockers.map((b) => `- ${b.id} ${b.name}: ${one(b.reason) || 'reason not recorded'}`));
  }
  return lines.join('\n');
}

const SYSTEM = `You help a QA tester shorten a daily status update. You receive, per user story, the open bugs and the blocked test cases, each with a TC id and its recorded text.
Group items that share the same problem or the same reason, and write ONE short plain-language line per group (max 25 words).
Rules:
- Use only what the recorded text says. Do not add causes, fixes, severity, opinions or anything not in the text. If unsure, keep the group small or reuse the recorded wording.
- Every TC id must appear in exactly one group. Do not invent ids. Do not drop ids.
- Do not write counts or numbers in the line (counts are added separately). No TC ids inside the line text.
- Keep bugs and blockers separate. Simple wording; no Playwright or code terms.
Reply with ONE JSON object: {"stories":[{"code":"SL-001","bugs":[{"title":"...","ids":["TC-1"]}],"blockers":[{"title":"...","ids":["TC-2","TC-3"]}]}]}`;

/** Validate the AI layout against the real items: unknown ids are dropped, repeats removed, forgotten items appended as-is. */
function checkGroups(raw: Row | undefined, f: Facts): Groups {
  const clean = (list: unknown, items: { id: string; text: string }[]): Group[] => {
    const known = new Set(items.map((i) => i.id));
    const used = new Set<string>();
    const out: Group[] = [];
    for (const x of Array.isArray(list) ? list : []) {
      const ids = (Array.isArray(x?.ids) ? x.ids : []).map(String).filter((id: string) => known.has(id) && !used.has(id));
      const title = one(String(x?.title ?? '').replace(/\bTC-\d+\b[,\s]*/g, ''), 200);
      if (!ids.length || !title) continue;
      ids.forEach((id: string) => used.add(id));
      out.push({ title, ids });
    }
    for (const i of items) if (!used.has(i.id)) out.push({ title: i.text, ids: [i.id] });
    return out;
  };
  return {
    bugs: clean(raw?.bugs, f.openBugs.map((b) => ({ id: b.id, text: `${b.name}: ${bugText(b)}` }))),
    blockers: clean(raw?.blockers, f.openBlockers.map((b) => ({ id: b.id, text: `${b.name}: ${one(b.reason) || 'reason not recorded'}` }))),
  };
}

export async function dailyUpdate(codes: string[], from?: string, to?: string, useAi = true) {
  const start = from || new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
  const end = to || new Date(new Date(start).getTime() + 86_400_000).toISOString();
  if (Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end))) throw Object.assign(new Error('Invalid date'), { status: 400 });

  const list = storyList();
  // A code saved before the stories moved to their Jira keys still picks its story.
  const picked = [...new Set(codes.map(storyCodeOf))].filter((c) => list.some((s) => s.code === c));
  if (!picked.length) throw Object.assign(new Error('Select at least one user story'), { status: 400 });

  const all = cases();
  const facts = picked.map((c) => storyFacts(c, start, end, all, list.find((s) => s.code === c)!));
  const t = facts.reduce((a, f) => ({ passed: a.passed + f.counts.passed, failed: a.failed + f.counts.failed, blocked: a.blocked + f.counts.blocked, notRun: a.notRun + f.counts.notRun, total: a.total + f.counts.total }), { passed: 0, failed: 0, blocked: 0, notRun: 0, total: 0 });

  let source: 'ai' | 'plain' = 'plain';
  let warning = '';
  let aiStories: Row[] = [];
  if (useAi && facts.some((f) => f.openBugs.length || f.openBlockers.length)) {
    try {
      const input = facts.map((f) => ({
        code: f.code,
        bugs: f.openBugs.map((b) => ({ id: b.id, text: `${b.name}: ${bugText(b)}` })),
        blockers: f.openBlockers.map((b) => ({ id: b.id, text: `${b.name}: ${one(b.reason, 400)}` })),
      }));
      const raw = await chat([{ role: 'system', content: SYSTEM }, { role: 'user', content: JSON.stringify(input) }], { json: true, maxTokens: 3500 });
      const parsed = JSON.parse(raw);
      aiStories = Array.isArray(parsed.stories) ? parsed.stories : [];
      source = 'ai';
    } catch (e) {
      warning = (e as Error).message;
    }
  }
  return {
    from: start, to: end, source, warning,
    overall: `Total ${t.total} | Passed ${t.passed} | Failed ${t.failed} | Blocked ${t.blocked} | Not executed ${t.notRun}`,
    stories: facts.map((f) => ({
      code: f.code,
      text: storyText(f, source === 'ai' ? checkGroups(aiStories.find((x) => x?.code === f.code), f) : undefined),
    })),
  };
}
