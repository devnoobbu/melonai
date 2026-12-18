import { FormEvent, useCallback, useEffect, useState } from 'react';
import App from './App';
import AiIntegrationPage, { aiReady } from './AiIntegration';
import { currentProject, Project, projectsApi, setCurrentProject } from './project';
import { promptDialog } from './Dialog';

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
        <input autoFocus={!first} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Customer Portal" maxLength={60} disabled={busy} />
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
      <p className="muted small">It starts empty: its own test cases, runs, E2E, Sanity, Access, stories, test data, settings and Melon Chat chats, in projects/&lt;name&gt;/.</p>
    </form>
  );
}

/** A new install: Claude Code or Codex must be installed and logged in before the first project is made. */
function FirstRun({ onCreated }: { onCreated: (p: Project) => void }) {
  const [ready, setReady] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    const check = () => aiReady().then((r) => { if (live) setReady(r); });
    check();
    const t = setInterval(check, 5000); // picks up a login done in the setup manager below or in a terminal
    return () => { live = false; clearInterval(t); };
  }, []);
  return (
    <div className="project-welcome first-run">
      <h1>Melon QA</h1>
      <p className="muted">Each project has its own test cases, runs, E2E and Sanity scenarios, access checks, user stories, test data, settings and Melon Chat chats. The AI login is shared by all of them.</p>
      <h2>Step 1 · Connect Claude Code or Codex {ready && <span className="badge s-passed">ready</span>}</h2>
      {!ready && <p className="muted">Install and log in to at least one of them.</p>}
      <AiIntegrationPage open />
      <h2>Step 2 · Create your first project</h2>
      {ready ? <NewProjectForm onCreated={onCreated} first />
        : <p className="muted">{ready === null ? 'Checking the AI CLIs…' : 'Available once Claude Code or Codex is installed and logged in.'}</p>}
    </div>
  );
}

export default function ProjectShell() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [active, setActive] = useState(currentProject());
  // Not chosen yet: start collapsed on phone-size screens, where the open menu leaves the dashboard no room.
  const [collapsed, setCollapsed] = useState(() => { try { const v = localStorage.getItem(COLLAPSED_KEY); return v === null ? window.innerWidth < 700 : v === '1'; } catch { return false; } });
  const [adding, setAdding] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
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
  // First load: the API may still be starting (npm run platform starts it alongside the UI, and
  // Vite answers 502 Bad Gateway until it listens), so retry for a few seconds before showing an error.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      for (let attempt = 1; !cancelled; attempt++) {
        try { await projectsApi.list(); break; } catch {
          if (attempt >= 15) break;
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      if (!cancelled) await load();
    })();
    return () => { cancelled = true; };
  }, [load]);

  const open = (slug: string) => {
    setAiOpen(false);
    if (slug === active) return;
    setCurrentProject(slug);
    setActive(slug);
    setAdding(false);
  };
  const toggle = () => setCollapsed((c) => {
    try { localStorage.setItem(COLLAPSED_KEY, c ? '0' : '1'); } catch { /* not remembered */ }
    return !c;
  });
  const created = (p: Project) => { setAiOpen(false); setProjects((l) => [...(l ?? []), p]); setAdding(false); setCurrentProject(p.slug); setActive(p.slug); };

  const project = projects?.find((p) => p.slug === active) ?? null;

  // Typing the name guards against a mis-click: this removes the project's whole folder and cannot be undone.
  const remove = async () => {
    if (!project) return;
    const typed = await promptDialog({
      title: `Delete "${project.name}"?`,
      message: 'Everything in it is removed: test cases, runs, screenshots, settings and chats. This cannot be undone.',
      input: { label: 'Type the project name to confirm', placeholder: project.name, mustMatch: project.name },
      confirmLabel: 'Delete project', danger: true,
    });
    if (typed === null) return;
    try { await projectsApi.remove(project.slug); setAiOpen(false); await load(); } catch (e) { setError((e as Error).message); }
  };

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
            <button key={p.slug} className={'project-item' + (p.slug === active && !aiOpen ? ' on' : '')} onClick={() => open(p.slug)} title={p.description ? `${p.name} — ${p.description}` : p.name} aria-current={p.slug === active ? 'page' : undefined}>
              <span className="project-avatar">{initials(p.name)}</span>
              {!collapsed && <span className="project-name">{p.name}</span>}
            </button>
          ))}
        </nav>
        {!projects?.length ? null : adding && !collapsed
          ? <NewProjectForm onCreated={created} onCancel={() => setAdding(false)} />
          : (
            <button className="project-item project-add" onClick={() => { setCollapsed(false); setAdding(true); }} title="Add a project" aria-label="Add a project">
              <span className="project-avatar">+</span>
              {!collapsed && <span className="project-name">New project</span>}
            </button>
          )}
        {project && (
          <button className="project-item project-delete" onClick={remove} title={`Delete ${project.name}`} aria-label={`Delete ${project.name}`}>
            <span className="project-avatar">×</span>
            {!collapsed && <span className="project-name">Delete project</span>}
          </button>
        )}
        <button className={'project-item project-ai' + (aiOpen ? ' on' : '')} onClick={() => setAiOpen(true)} title="AI Integration: Claude Code and Codex, shared by every project" aria-label="AI Integration" aria-current={aiOpen ? 'page' : undefined}>
          <span className="project-avatar">AI</span>
          {!collapsed && <span className="project-name">AI Integration</span>}
        </button>
      </aside>

      <main className="project-main">
        {error && <div className="error-bar">Projects could not be loaded: {error}</div>}
        {projects === null ? <p className="muted project-loading">Loading projects…</p>
          : !project ? <FirstRun onCreated={created} />
          : aiOpen ? <div className="project-ai-page"><h1>AI Integration</h1><AiIntegrationPage open /></div>
          : <App key={project.slug} project={project} onOpenAiSetup={() => setAiOpen(true)} />}
      </main>
    </div>
  );
}
