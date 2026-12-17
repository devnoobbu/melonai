// The Melon QA project the dashboard is showing. Every request to the QA API (/api, /artifacts) and to the Melon Chat
// service names it (header x-melon-project), so each project has its own test cases, runs, chats and settings. The
// project is chosen in the side menu (ProjectShell.tsx) and remembered per browser.

export interface Project { slug: string; name: string; description: string; createdAt: string }

const KEY = 'melon:project';
let current = (() => { try { return localStorage.getItem(KEY) ?? ''; } catch { return ''; } })();

export const currentProject = () => current;

export function setCurrentProject(slug: string) {
  current = slug;
  try { localStorage.setItem(KEY, slug); } catch { /* storage unavailable: still works for this session */ }
}

/** A URL the browser loads by itself (an image, a download link): it cannot send the header, so it carries ?project=. */
export const withProject = (url: string) => (current ? `${url}${url.includes('?') ? '&' : '?'}project=${encodeURIComponent(current)}` : url);

/** localStorage key of a remembered UI value (filters, drafts...) of the current project. */
export const projectKey = (key: string) => `melon:${current || '-'}:${key}`;

/** Adds the project header to every request for the QA API, its screenshots and the Melon Chat service. */
export function installProjectFetch(serviceUrl: string) {
  const original = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const ours = url.startsWith('/api') || url.startsWith('/artifacts') || url.startsWith(serviceUrl) || url.startsWith(`${location.origin}/api`);
    if (!ours || !current) return original(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has('x-melon-project')) headers.set('x-melon-project', current);
    return original(input, { ...init, headers });
  };
}

async function json<T>(r: Response): Promise<T> {
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((body as { error?: string }).error ?? r.statusText);
  return body as T;
}

export const projectsApi = {
  list: () => fetch('/api/projects', { cache: 'no-store' }).then((r) => json<Project[]>(r)),
  create: (name: string, description: string) =>
    fetch('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, description }) }).then((r) => json<Project>(r)),
  update: (slug: string, patch: { name?: string; description?: string }) =>
    fetch(`/api/projects/${encodeURIComponent(slug)}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) }).then((r) => json<Project>(r)),
  remove: (slug: string) => fetch(`/api/projects/${encodeURIComponent(slug)}`, { method: 'DELETE' }).then((r) => json<{ ok: true }>(r)),
};
