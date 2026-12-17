import { FormEvent, useCallback, useEffect, useState } from 'react';
import App from './App';
import { currentProject, Project, projectsApi, setCurrentProject } from './project';

// The Melon QA frame: a side menu of projects (collapsible) and, next to it, the whole dashboard of the chosen project.
// A project is a world of its own: switching remounts the dashboard, so nothing (lists, filters, open chats) carries over.

const COLLAPSED_KEY = 'melon:sidebar-collapsed';
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';

function NewProjectForm({ onCreated, onCancel, first }: { onCreated: (p: Project) => void; onCancel?: () => void; first?: boolean }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try { onCreated(await projectsApi.create(name, description)); } catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  };
  return (
    <form className={'project-form' + (first ? ' first' : '')} onSubmit={submit}>
      <label className="field">
        <div className="field-label">Project name</div>
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Customer Portal" maxLength={60} disabled={busy} />
      </label>
      <label className="field">
        <div className="field-label">What it tests (optional)</div>
        <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="e.g. React web app with SSO login" maxLength={300} disabled={busy} />
      </label>
      {err && <div className="error-bar small">{err}</div>}
      <div className="project-form-actions">
        <button className="btn primary" type="submit" disabled={busy || !name.trim()}>{busy ? 'Creating…' : 'Create project'}</button>
        {onCancel && <button className="btn" type="button" onClick={onCancel} disabled={busy}>Cancel</button>}
      </div>
      <p className="muted small">It starts empty: its own test cases, runs, E2E, Sanity, Access, stories, test data, settings and AI Terminal chats, in projects/&lt;name&gt;/.</p>
    </form>
  );
}

export default function ProjectShell() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [active, setActive] = useState(currentProject());
  const [collapsed, setCollapsed] = useState(() => { try { return localStorage.getItem(COLLAPSED_KEY) === '1'; } catch { return false; } });
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await projectsApi.list();
      setProjects(list);
      setError(null);
      // The remembered project is gone (or none yet): open the first one.
      if (!list.some((p) => p.slug === currentProject())) {
        const slug = list[0]?.slug ?? '';
        setCurrentProject(slug);
        setActive(slug);
      }
    } catch (e) { setError((e as Error).message); setProjects((p) => p ?? []); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const open = (slug: string) => {
    if (slug === active) return;
    setCurrentProject(slug);
    setActive(slug);
    setAdding(false);
  };
  const toggle = () => setCollapsed((c) => {
    try { localStorage.setItem(COLLAPSED_KEY, c ? '0' : '1'); } catch { /* not remembered */ }
    return !c;
  });
  const created = (p: Project) => { setProjects((l) => [...(l ?? []), p]); setAdding(false); setCurrentProject(p.slug); setActive(p.slug); };

  const project = projects?.find((p) => p.slug === active) ?? null;

  return (
    <div className={'melon-shell' + (collapsed ? ' collapsed' : '')}>
      <aside className="project-nav" aria-label="Projects">
        <div className="project-nav-head">
          {!collapsed && <span className="project-nav-title">Projects</span>}
          <button className="icon project-nav-toggle" onClick={toggle} title={collapsed ? 'Expand the project menu' : 'Collapse the project menu'} aria-label={collapsed ? 'Expand the project menu' : 'Collapse the project menu'} aria-expanded={!collapsed}>
            {collapsed ? '»' : '«'}
          </button>
        </div>
        <nav className="project-list">
          {(projects ?? []).map((p) => (
            <button key={p.slug} className={'project-item' + (p.slug === active ? ' on' : '')} onClick={() => open(p.slug)} title={p.description ? `${p.name} — ${p.description}` : p.name} aria-current={p.slug === active ? 'page' : undefined}>
              <span className="project-avatar">{initials(p.name)}</span>
              {!collapsed && <span className="project-name">{p.name}</span>}
            </button>
          ))}
        </nav>
        {adding && !collapsed
          ? <NewProjectForm onCreated={created} onCancel={() => setAdding(false)} />
          : (
            <button className="project-item project-add" onClick={() => { setCollapsed(false); setAdding(true); }} title="Add a project" aria-label="Add a project">
              <span className="project-avatar">+</span>
              {!collapsed && <span className="project-name">New project</span>}
            </button>
          )}
      </aside>

      <main className="project-main">
        {error && <div className="error-bar">Projects could not be loaded: {error}</div>}
        {projects === null ? <p className="muted project-loading">Loading projects…</p>
          : !project ? (
            <div className="project-welcome">
              <h1>Melon QA</h1>
              <p className="muted">Create your first project. Each project has its own test cases, runs, E2E and Sanity scenarios, access checks, user stories, test data, settings and AI Terminal.</p>
              <NewProjectForm onCreated={created} first />
            </div>
          )
          : <App key={project.slug} project={project} />}
      </main>
    </div>
  );
}
