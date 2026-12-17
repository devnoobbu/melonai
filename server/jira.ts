import { envValue, readEnvFile, setEnv, writeEnvFile } from './env';

// Jira connection: the Settings page stores the site, login and board in .env, the Melon Chat's "Jira board"
// panel lists the board's issues and imports one into User stories. The only write is createBug(): a Bug ticket made
// from a failed case when the tester clicks "Create in Jira" (after a preview), with its screenshot attached.
// Jira Cloud signs in with email + API token (Basic), Jira Server / Data Center with a personal access token (Bearer).

type Row = Record<string, any>;
const KEYS = { url: 'JIRA_BASE_URL', email: 'JIRA_EMAIL', token: 'JIRA_API_TOKEN', boardId: 'JIRA_BOARD_ID', boardName: 'JIRA_BOARD_NAME', jql: 'JIRA_JQL', acField: 'JIRA_AC_FIELD' } as const;
type Key = keyof typeof KEYS;
const MAX_ISSUES = 300;

export class JiraError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function config() {
  return Object.fromEntries(Object.entries(KEYS).map(([k, env]) => [k, envValue(env)])) as Record<Key, string>;
}

export function jiraSettings() {
  const c = config();
  return {
    configured: !!(c.url && c.token), url: c.url, email: c.email, tokenSet: !!c.token, tokenHint: c.token ? `…${c.token.slice(-4)}` : '',
    boardId: c.boardId, boardName: c.boardName, jql: c.jql, acField: c.acField,
  };
}

/** Accepts the site address or any board link (Cloud ".../boards/12", Server "RapidBoard.jspa?rapidView=12"). */
export function parseSite(raw: string): { url: string; boardId?: string } {
  let u: URL;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { throw new JiraError(400, 'Jira address is not a valid URL'); }
  const boardId = /\/boards\/(\d+)/.exec(u.pathname)?.[1] ?? u.searchParams.get('rapidView') ?? undefined;
  // Cut at the first app path; what is left is the site (Server may run under a context path such as /jira).
  const cut = u.pathname.search(/\/(jira\/(software|core|servicedesk)\/|secure\/|browse\/|projects\/|plugins\/)/);
  const base = (cut >= 0 ? u.pathname.slice(0, cut) : u.pathname).replace(/\/+$/, '');
  return { url: u.origin + base, boardId };
}

/** body: any of url, email, token, boardId, boardName, jql, acField; clearToken: true removes the token. */
export function saveJiraSettings(input: Row) {
  const values: Partial<Record<Key, string>> = {};
  for (const k of Object.keys(KEYS) as Key[]) {
    if (input?.[k] === undefined) continue;
    const v = String(input[k] ?? '').trim();
    if (/[\r\n]/.test(v)) throw new JiraError(400, 'Values cannot contain line breaks');
    values[k] = v;
  }
  if (values.url) {
    const site = parseSite(values.url);
    values.url = site.url;
    if (site.boardId && values.boardId === undefined) { values.boardId = site.boardId; values.boardName = ''; }
  }
  if (values.boardId && !/^\d+$/.test(values.boardId)) throw new JiraError(400, 'Board ID must be a number');
  if (values.acField && !/^customfield_\d+$/.test(values.acField)) throw new JiraError(400, 'Acceptance criteria field must look like customfield_10050');
  if (!values.token) delete values.token; // empty = keep the saved token
  if (input?.clearToken) values.token = '';
  let content = readEnvFile();
  for (const [k, v] of Object.entries(values)) content = setEnv(content, KEYS[k as Key], v!);
  writeEnvFile(content);
  return jiraSettings();
}

// Scoped API tokens (Atlassian's "API token with scopes") are refused on the site address and only work through the
// gateway api.atlassian.com/ex/jira/<cloudId>. After a refusal on the site, Cloud logins retry there and remember which worked.
let gateway: { site: string; token: string; base: string | null } | null = null;

async function gatewayBase(site: string): Promise<string | null> {
  try {
    const r = await fetch(`${site}/_edge/tenant_info`, { signal: AbortSignal.timeout(10_000) });
    const id = r.ok ? String(((await r.json()) as Row).cloudId ?? '') : '';
    return id ? `https://api.atlassian.com/ex/jira/${id}` : null;
  } catch { return null; }
}

async function send(base: string, path: string, auth: string, init: RequestInit = {}) {
  try {
    return await fetch(base + path, { ...init, headers: { accept: 'application/json', authorization: auth, ...(init.headers as Record<string, string>) }, signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new JiraError(502, `Cannot reach Jira at ${base}: ${String((e as any).cause?.code ?? (e as Error).message)}`);
  }
}

const jiraGet = (path: string) => jiraRequest(path);

async function jiraRequest(path: string, init: RequestInit = {}): Promise<Row> {
  const c = config();
  if (!c.url || !c.token) throw new JiraError(409, 'Jira is not set up yet. Add the connection in Settings → Jira connection.');
  const auth = c.email ? `Basic ${Buffer.from(`${c.email}:${c.token}`).toString('base64')}` : `Bearer ${c.token}`;
  const known = gateway?.site === c.url && gateway.token === c.token ? gateway.base : undefined;
  let res = await send(known ?? c.url, path, auth, init);
  if ((res.status === 401 || res.status === 403) && known === undefined && c.email && /\.atlassian\.net$/i.test(new URL(c.url).hostname)) {
    const base = await gatewayBase(c.url);
    const retry = base ? await send(base, path, auth, init) : null;
    if (retry && retry.status !== 401 && retry.status !== 403) { gateway = { site: c.url, token: c.token, base }; res = retry; }
  }
  if (res.ok && known === undefined && !gateway) gateway = { site: c.url, token: c.token, base: null };
  const body: any = await res.json().catch(() => null);
  if (res.ok && body) return body;
  const detail = body?.errorMessages?.join(' ') || body?.message || Object.values(body?.errors ?? {}).join(' ') || '';
  // Jira's own reason for a refused login, e.g. AUTHENTICATED_FAILED, AUTHENTICATION_DENIED (CAPTCHA after failed logins).
  const reason = res.headers.get('x-seraph-loginreason') ?? res.headers.get('x-failure-category') ?? '';
  const why = [reason && `Jira's reason: ${reason}`, detail].filter(Boolean).join('. ');
  if (res.status === 401 || (res.status === 403 && /AUTHENTICAT|CAPTCHA/i.test(reason + detail))) throw new JiraError(502,
    `Jira refused the login (${res.status}${why ? `, ${why}` : ''}). Check that the email is the Atlassian account that can open ${c.url} ` +
    'and that the API token was created while logged in as that account. A token with scopes needs the read scopes for Jira and Jira Software ' +
    '(read:jira-work, read:jira-user, read:board-scope:jira-software, read:project:jira). If it still fails, your Atlassian admin may have turned off API token logins.');
  if (res.status === 403) throw new JiraError(502, `Jira says this account may not see it (403)${why ? `: ${why}` : ''}. Check the account's access to the project / board, or the token's scopes.`);
  if (res.status === 404) throw new JiraError(502, `Not found in Jira (404). Check the address and board.${why ? ` ${why}` : ''}`);
  throw new JiraError(502, `Jira error (${res.status}): ${why || res.statusText || 'unexpected answer'}`);
}

export async function testJira() {
  const me = await jiraGet('/rest/api/2/myself');
  const { boardId } = config();
  const board = boardId ? await jiraGet(`/rest/agile/1.0/board/${boardId}`).catch((e): Row => ({ error: (e as Error).message })) : null;
  return { ok: true, user: String(me.displayName ?? me.name ?? me.emailAddress ?? ''), board: board && !board.error ? String(board.name) : null, boardError: board?.error ?? null };
}

export async function listBoards(name: string) {
  const q = new URLSearchParams({ maxResults: '50' });
  if (name.trim()) q.set('name', name.trim());
  const r = await jiraGet(`/rest/agile/1.0/board?${q}`);
  return (r.values ?? []).map((b: Row) => ({ id: String(b.id), name: String(b.name), type: String(b.type ?? ''), project: String(b.location?.projectKey ?? b.location?.displayName ?? '') }));
}

// ---- issue text: Cloud may answer in Atlassian Document Format (JSON), Server in wiki markup ----

function adfText(node: any, list = ''): string {
  if (!node || typeof node !== 'object') return '';
  const kids = (n: any, l = list) => (n.content ?? []).map((k: any) => adfText(k, l)).join('');
  switch (node.type) {
    case 'text': return node.text ?? '';
    case 'hardBreak': return '\n';
    case 'paragraph': case 'heading': return kids(node) + '\n';
    case 'bulletList': return (node.content ?? []).map((k: any) => adfText(k, '- ')).join('');
    case 'orderedList': return (node.content ?? []).map((k: any, i: number) => adfText(k, `${i + 1}. `)).join('');
    case 'listItem': return list + kids(node, '').trim().replace(/\n/g, '\n   ') + '\n';
    case 'codeBlock': case 'blockquote': case 'panel': return kids(node) + '\n';
    case 'mention': return node.attrs?.text ?? '';
    case 'inlineCard': return node.attrs?.url ?? '';
    default: return kids(node);
  }
}

function wikiText(s: string): string {
  return s
    .replace(/^h\d\.\s*/gm, '')
    .replace(/^(\s*)[*#-]+\s+/gm, (_m, sp) => `${sp}- `)
    .replace(/\{(noformat|code|quote|panel)[^}]*\}/g, '')
    .replace(/\{color[^}]*\}/g, '')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/\[([^|\]]+)\|([^\]]+)\]/g, '$1 ($2)');
}

export const toText = (v: unknown): string => {
  const raw = v == null ? '' : typeof v === 'string' ? wikiText(v) : typeof v === 'object' ? adfText(v) : String(v);
  return raw.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
};

function issueOf(i: Row, base: string, acField: string) {
  const f = i.fields ?? {};
  return {
    key: String(i.key), url: `${base}/browse/${i.key}`, summary: String(f.summary ?? ''),
    type: String(f.issuetype?.name ?? ''), status: String(f.status?.name ?? ''), statusCategory: String(f.status?.statusCategory?.key ?? ''),
    priority: String(f.priority?.name ?? ''), assignee: String(f.assignee?.displayName ?? ''), labels: (f.labels ?? []) as string[],
    updated: String(f.updated ?? ''), created: String(f.created ?? ''), resolved: String(f.resolutiondate ?? ''),
    description: toText(f.description), acceptance: acField ? toText(f[acField]) : '',
    resolution: String(f.resolution?.name ?? ''), parent: String(f.parent?.key ?? ''),
    parentType: String(f.parent?.fields?.issuetype?.name ?? ''), parentSummary: String(f.parent?.fields?.summary ?? ''),
    // Linked issues with their type, e.g. the story a bug was found in ("relates to PROJ-50").
    links: ((f.issuelinks ?? []) as Row[]).map((l) => l.outwardIssue ?? l.inwardIssue).filter(Boolean)
      .map((o: Row) => ({ key: String(o.key), type: String(o.fields?.issuetype?.name ?? '') })),
  };
}
export type JiraIssue = ReturnType<typeof issueOf>;

const fieldList = (acField: string) => ['summary', 'description', 'status', 'issuetype', 'priority', 'assignee', 'labels', 'updated', 'created', 'resolutiondate', 'resolution', 'parent', 'issuelinks', ...(acField ? [acField] : [])].join(',');

/** Only the Bug tickets on the board, to link a failed test case to. Asked of Jira with JQL so stories do not crowd the
 *  bugs out of MAX_ISSUES; a site without an issue type named "Bug" falls back to filtering the board by type name. */
export async function boardBugs() {
  try {
    return await boardIssues('issuetype = Bug');
  } catch (e) {
    if ((e as JiraError).status === 409) throw e;
    const all = await boardIssues();
    const issues = all.issues.filter((i) => /bug|defect/i.test(i.type));
    return { ...all, total: issues.length, truncated: all.truncated, issues };
  }
}

/** The issues on the chosen board (filtered by the saved JQL, plus `extraJql` if given), newest first, up to MAX_ISSUES. */
export async function boardIssues(extraJql = '') {
  const c = config();
  if (!c.boardId) throw new JiraError(409, 'No Jira board chosen yet. Pick one in Settings → Jira connection.');
  const jql = [c.jql && `(${c.jql.replace(/\s+order\s+by\s+.*$/i, '')})`, extraJql].filter(Boolean).join(' AND ');
  const out: JiraIssue[] = [];
  let total = 0;
  for (let startAt = 0; startAt < MAX_ISSUES; startAt += 100) {
    const q = new URLSearchParams({ startAt: String(startAt), maxResults: '100', fields: fieldList(c.acField) });
    if (jql) q.set('jql', extraJql ? jql : c.jql);
    const r = await jiraGet(`/rest/agile/1.0/board/${c.boardId}/issue?${q}`);
    const page = (r.issues ?? []) as Row[];
    total = Number(r.total ?? page.length);
    out.push(...page.map((i) => issueOf(i, c.url, c.acField)));
    if (!page.length || out.length >= total) break;
  }
  out.sort((a, b) => b.updated.localeCompare(a.updated));
  return { boardId: c.boardId, boardName: c.boardName, jql: c.jql, total, truncated: total > out.length, issues: out };
}

/** Issues of one agile list (a sprint or the backlog) in Jira's rank order, up to MAX_ISSUES. */
async function rankedIssues(path: string, c: Record<Key, string>) {
  const out: JiraIssue[] = [];
  let total = 0;
  for (let startAt = 0; startAt < MAX_ISSUES; startAt += 100) {
    const q = new URLSearchParams({ startAt: String(startAt), maxResults: '100', fields: fieldList(c.acField) });
    if (c.jql) q.set('jql', c.jql.replace(/\s+order\s+by\s+.*$/i, ''));
    const r = await jiraGet(`${path}?${q}`);
    const page = (r.issues ?? []) as Row[];
    total = Number(r.total ?? page.length);
    out.push(...page.map((i) => issueOf(i, c.url, c.acField)));
    if (!page.length || out.length >= total) break;
  }
  return { total, issues: out };
}

/** The board laid out like Jira's backlog view: active sprints, future sprints, then the backlog; closed sprints last.
 *  An issue carried over from a closed sprint is shown only in the sprint it is in now. A board without sprints (Kanban)
 *  answers with the flat list and no groups. */
export async function boardView() {
  const c = config();
  const lists = await sprintLists();
  if (!lists) return { ...(await boardIssues()), boardName: c.boardName, groups: null };
  const current = new Set(lists.groups.flatMap((g) => (g.state === 'closed' ? [] : g.issues.map((i) => i.key))));
  const groups = lists.groups.map((g) => ({ ...g, issues: g.state === 'closed' ? g.issues.filter((i) => !current.has(i.key)) : g.issues }));
  const issues = groups.flatMap((g) => g.issues);
  return { boardId: c.boardId, boardName: lists.boardName, jql: c.jql, total: issues.length, truncated: groups.some((g) => g.truncated), issues, groups };
}

/** Every list of the scrum board (open sprints, backlog, closed sprints newest first) with all its issues: a closed sprint
 *  still lists the issues carried over from it. null for a board without sprints (Kanban). */
export async function sprintLists() {
  const c = config();
  if (!c.boardId) throw new JiraError(409, 'No Jira board chosen yet. Pick one in Settings → Jira connection.');
  const board = await jiraGet(`/rest/agile/1.0/board/${c.boardId}`);
  if (board.type !== 'scrum') return null;
  const sprints: Row[] = [];
  for (let startAt = 0; ; startAt += 50) {
    const r = await jiraGet(`/rest/agile/1.0/board/${c.boardId}/sprint?startAt=${startAt}&maxResults=50`);
    sprints.push(...(r.values ?? []));
    if (r.isLast !== false || !(r.values ?? []).length) break;
  }
  const byStart = (a: Row, b: Row) => String(a.startDate ?? '').localeCompare(String(b.startDate ?? ''));
  const open = sprints.filter((s) => s.state !== 'closed').sort((a, b) => Number(b.state === 'active') - Number(a.state === 'active') || byStart(a, b));
  const closed = sprints.filter((s) => s.state === 'closed').sort((a, b) => byStart(b, a)); // newest first
  const meta = [
    ...open.map((s) => ({ s, path: `sprint/${s.id}/issue` })),
    { s: { id: 'backlog', name: 'Backlog', state: 'backlog' } as Row, path: 'backlog' },
    ...closed.map((s) => ({ s, path: `sprint/${s.id}/issue` })),
  ];
  const lists = await Promise.all(meta.map((m) => rankedIssues(`/rest/agile/1.0/board/${c.boardId}/${m.path}`, c)));
  const groups = meta.map(({ s }, k) => ({
    id: String(s.id), name: String(s.name), state: String(s.state), goal: String(s.goal ?? ''), startDate: String(s.startDate ?? ''), endDate: String(s.endDate ?? ''),
    total: lists[k].total, truncated: lists[k].total > lists[k].issues.length, issues: lists[k].issues,
  }));
  return { boardName: c.boardName || String(board.name ?? ''), groups };
}

export async function getIssue(key: string) {
  if (!/^[A-Z][A-Z0-9_]*-\d+$/i.test(key)) throw new JiraError(400, 'Issue key must look like PROJ-61');
  const c = config();
  const raw = await jiraGet(`/rest/api/2/issue/${encodeURIComponent(key.toUpperCase())}?fields=${fieldList(c.acField)},comment`);
  // The comment thread often holds the BA's confirmations, oldest first.
  const comments = ((raw.fields?.comment?.comments ?? []) as Row[]).map((m) => ({
    author: String(m.author?.displayName ?? ''), created: String(m.created ?? ''), updated: String(m.updated ?? ''), body: toText(m.body),
  }));
  return { ...issueOf(raw, c.url, c.acField), comments };
}

/** The Jira project new bugs go to: VITE_JIRA_PROJECT_KEY in .env (also used by User stories), else ''. */
export const defaultProjectKey = () => envValue('VITE_JIRA_PROJECT_KEY').trim().toUpperCase();

/**
 * Creates a Bug in Jira (REST v2: works on Cloud and Server / Data Center) and attaches the screenshot.
 * The token needs permission to create issues (scoped tokens: write:jira-work). Returns the new key and its link.
 */
export async function createBug(input: { projectKey: string; summary: string; description: string; priority?: string; screenshot?: { name: string; data: Buffer } | null }) {
  const projectKey = String(input.projectKey ?? '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*$/.test(projectKey)) throw new JiraError(400, 'Enter the Jira project key, e.g. PROJ');
  const summary = String(input.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 250);
  if (!summary) throw new JiraError(400, 'The summary is empty');
  const fields: Row = { project: { key: projectKey }, issuetype: { name: 'Bug' }, summary, description: String(input.description ?? '').slice(0, 30_000) };
  if (input.priority) fields.priority = { name: input.priority };
  let created: Row;
  try {
    created = await jiraRequest('/rest/api/2/issue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fields }) });
  } catch (e) {
    // Some projects do not use the Priority field on their create screen: try again without it.
    if (!fields.priority || !/priority/i.test((e as Error).message)) throw e;
    delete fields.priority;
    created = await jiraRequest('/rest/api/2/issue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fields }) });
  }
  const key = String(created.key ?? '');
  if (!key) throw new JiraError(502, 'Jira did not return the new issue key');
  let attachError = '';
  if (input.screenshot) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(input.screenshot.data)], { type: 'image/png' }), input.screenshot.name);
    try { await jiraRequest(`/rest/api/2/issue/${key}/attachments`, { method: 'POST', headers: { 'X-Atlassian-Token': 'no-check' }, body: form }); }
    catch (e) { attachError = (e as Error).message; } // the ticket exists: report, do not fail
  }
  return { key, url: `${config().url}/browse/${key}`, attachError };
}
