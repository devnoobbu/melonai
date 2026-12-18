import { usePersisted } from './usePersisted';
import { useFillViewport } from './useFillViewport';
import { useScrollLimit } from './useScrollLimit';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ResultEditor } from './Bugs';
import { Timeline } from './History';
import IssuesPage from './Issues';
import ShotLink, { TraceButton } from './ShotLink';
import SettingsPage from './Settings';
import ReportPage from './Report';
import TrashPage from './Trash';
import TestDataPage from './TestData';
import UserStoriesPage from './UserStories';
import AiTerminal from './terminal/AiTerminal';
import ChatWidget from './terminal/ChatWidget';
import { Spark } from './terminal/icons';
import CaseEditor from './CaseEditor';
import ImportCases from './ImportCases';
import StartTesting from './StartTesting';
import ExportResults from './ExportResults';
import GroupsDrawer, { GroupTags } from './Groups';
import SearchToggle from './SearchToggle';
import AutoWidth from './AutoWidth';
import AutoReviewPanel from './AutoReview';
import RegressionPage from './Regression';
import E2EPage from './E2E';
import UamPage from './Uam';
import { isFlaky, RunProgress, RunChanges, api, caseFields, TestCase, Run, RunDetail, HistoryItem, CaseGroup, RegressionOverview, UserStorySummary } from './api';
import { statusLabel } from './status';
import { projectKey, type Project } from './project';

import KnowledgePage from './Knowledge';
import { confirmDialog } from './Dialog';
const ShellPage = lazy(() => import('./Shell')); // xterm.js is large, only load it when the tab opens

type Tab = 'cases' | 'runs' | 'regression' | 'e2e' | 'sanity' | 'uam' | 'bugs' | 'report' | 'stories' | 'data' | 'knowledge' | 'ai' | 'shell' | 'trash' | 'settings';
// The tab bar shows groups; a group with several pages shows them as chips under the bar. Each page keeps its own tab id
// (saved tabs and links keep working), and a group reopens the page last used in it.
const TAB_GROUPS: { id: string; label: string; title?: string; end?: boolean; tabs: [Tab, string, string?][] }[] = [
  { id: 'cases', label: 'Test cases', tabs: [['cases', 'Test cases']] },
  { id: 'runs', label: 'Runs', tabs: [
    ['runs', 'SIT runs', 'Run history of the test cases: sets their status, Bugs & Blocked and the Test Report'],
    ['regression', '↺ Regression', 'Regression runs: own counter, results and issues, kept apart from SIT and the Test Report'],
    ['e2e', '⇄ E2E', 'End-to-end scenarios across modules: own list, runs and stage results, kept apart from the test cases'],
    ['sanity', '✓ Sanity', 'Sanity check after each Dev deployment: short scenarios that every role signs in and each core transaction works once'],
    ['uam', '🔐 Access', 'User access management: test cases that check the roles work as intended, kept apart from the Test cases tab'],
  ] },
  { id: 'bugs', label: 'Bugs & Blocked', tabs: [['bugs', 'Bugs & Blocked']] },
  { id: 'reports', label: 'Reports', tabs: [['report', 'QA Updates'], ['stories', '📘 User stories']] },
  { id: 'data', label: '🗂 Project', tabs: [['data', 'Test data', 'Environments, accounts and input data the automation uses'], ['knowledge', '📚 Knowledge', 'Reference documents (BRD, specs, export templates) with a preview']] },
  { id: 'ai', label: 'Melon Chat', tabs: [['ai', 'Melon Chat']] },
  { id: 'more', label: '⚙', title: 'Settings, Trash and Shell', end: true, tabs: [['settings', '⚙ Settings'], ['trash', '🗑 Trash'], ['shell', '>_ Shell']] },
];
const TAB_ORDER = TAB_GROUPS.flatMap((g) => g.tabs.map((t) => t[0]));
const groupOf = (t: Tab) => TAB_GROUPS.find((g) => g.tabs.some((x) => x[0] === t))!;

const NOT_AUTOMATED = 'Not Automated';
const NOT_RUN = 'Not Run Yet';

const effectiveStatus = (t: TestCase) => t.last_status ?? (t.automated ? NOT_RUN : NOT_AUTOMATED);
const cls = (s: string) => 'badge s-' + s.toLowerCase().replace(/\s+/g, '-');
const Badge = ({ status }: { status: string }) => <span className={cls(status)}>{statusLabel(status)}</span>;

const fmtTime = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : '—');
const fmtDur = (ms?: number | null) => {
  if (ms == null) return '—';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const secs = Math.round(ms / 1000);
  return `${Math.floor(secs / 60)} min ${secs % 60} s`;
};
const runDuration = (r: Run) =>
  r.finished_at ? fmtDur(new Date(r.finished_at).getTime() - new Date(r.started_at).getTime()) : 'running…';

export default function App({ project, onOpenAiSetup }: { project: Project; onOpenAiSetup: () => void }) {
  const [reg, setReg] = useState<RegressionOverview | null>(null);
  const [savedTab, setSavedTab] = usePersisted<Tab | 'blocked'>('tab', 'cases');
  const tab: Tab = savedTab === 'blocked' || !TAB_ORDER.includes(savedTab) ? (savedTab === 'blocked' ? 'bugs' : 'cases') : savedTab; // Bugs and Blocked are one tab now
  const [lastInGroup, setLastInGroup] = usePersisted<Record<string, Tab>>('tabLast', {});
  const setTab = (t: Tab) => { setSavedTab(t); setLastInGroup({ ...lastInGroup, [groupOf(t).id]: t }); };
  const group = groupOf(tab);
  const [knowledgeKey, setKnowledgeKey] = useState(0);
  // Melon Chat's knowledge list opens a document here (window event: the chat panel sits a few components away).
  useEffect(() => {
    const open = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (id) try { localStorage.setItem(projectKey('knowledge.selected'), JSON.stringify(id)); } catch { /* storage unavailable */ }
      setTab('knowledge');
      setKnowledgeKey((k) => k + 1); // remount when the page is already open, so it picks the document up
    };
    window.addEventListener('melon:open-knowledge', open);
    return () => window.removeEventListener('melon:open-knowledge', open);
  });
  // slide direction: the new tab enters from the side it sits on, relative to the previous tab
  const prevTab = useRef(tab);
  const slide = TAB_ORDER.indexOf(tab) >= TAB_ORDER.indexOf(prevTab.current) ? 'from-right' : 'from-left';
  useEffect(() => { prevTab.current = tab; }, [tab]);
  const [cases, setCases] = useState<TestCase[]>([]);
  const [groups, setGroups] = useState<CaseGroup[]>([]);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [runs, setRuns] = useState<Run[]>([]);
  const [activeRunId, setActiveRunId] = useState<number | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [casesWrap, setCasesWrap] = useState<HTMLDivElement | null>(null);
  useFillViewport(casesWrap);
  const [tabsEl, setTabsEl] = useState<HTMLElement | null>(null);
  const [paneEl, setPaneEl] = useState<HTMLDivElement | null>(null);
  useScrollLimit(tabsEl, paneEl);
  const [headed, setHeaded] = usePersisted('headed', false);
  const [error, setError] = useState<string | null>(null);
  const [openCase, setOpenCase] = useState<TestCase | null>(null);
  const [openRun, setOpenRun] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  // 🚀 Start testing: the main button while the project is new (server/start-testing.ts); after that the form asks to confirm.
  const [isNew, setIsNew] = useState(false);
  const [starting, setStarting] = useState(false);
  const [chatKey, setChatKey] = useState(0);
  useEffect(() => { api.startTesting().then((r) => setIsNew(r.available)).catch(() => {}); }, [cases.length]);

  const [q, setQ] = usePersisted('cases.q', '');
  const [moduleF, setModuleF] = usePersisted('cases.module', '');
  const [statusF, setStatusF] = usePersisted('cases.status', '');
  const [groupF, setGroupF] = usePersisted('cases.group', ''); // '' = all, 'none' = in no group, else a group id
  const [storyF, setStoryF] = usePersisted('cases.story', ''); // a story code (= its Jira ticket): every case linked to it, from any module
  const [storyRows, setStoryRows] = useState<UserStorySummary[]>([]);

  const refresh = useCallback(async () => {
    try {
      const [c, r, s, g] = await Promise.all([api.testCases(), api.runs(), api.status(), api.groups()]);
      setCases(c); setRuns(r); setActiveRunId(s.activeRunId); setGroups(g);
      setError(null);
    } catch (e) {
      setError('Cannot reach the dashboard server. Is "npm run dashboard" running?');
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    const t = setInterval(refresh, activeRunId ? 2000 : 15000);
    return () => clearInterval(t);
  }, [refresh, activeRunId]);

  const start = async (opts: { ids?: string[]; module?: string }) => {
    try {
      const { runId } = await api.startRun({ ...opts, headed });
      setActiveRunId(runId);
      setSelected(new Set());
      setOpenRun(runId);
      setTab('runs');
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const rerun = async (id: number) => {
    try {
      await api.rerunRun(id);
      setOpenRun(id);
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const modules = useMemo(() => [...new Set(cases.map((c) => c.module))], [cases]);
  const statuses = useMemo(() => [...new Set(cases.map((c) => statusLabel(effectiveStatus(c))))].sort(), [cases]);
  // The server decides which cases belong to which story (older codes, tickets that continue another story's AC numbers).
  const caseLinks = cases.map((c) => c.id + c.requirement_ids).join();
  useEffect(() => { api.userStories().then((r) => setStoryRows(r.stories)).catch(() => {}); }, [caseLinks]);
  const stories = useMemo(() => storyRows.filter((s) => s.total > 0), [storyRows]);
  // A filter saved before the stories moved to their Jira keys (TR-003) still finds its story (PROJ-28).
  const storyRow = storyF ? storyRows.find((s) => s.code === storyF || (s.aliases ?? '').split(', ').includes(storyF)) : undefined;
  const storyCode = storyRow?.code ?? storyF;
  const storyIds = useMemo(() => (storyRow ? new Set(storyRow.caseIds ?? []) : null), [storyRow]);
  const inScope = useCallback((c: TestCase) =>
    (!moduleF || c.module === moduleF) && (!storyIds || storyIds.has(c.id)), [moduleF, storyIds]);

  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return cases.filter((c) =>
      inScope(c) &&
      (!statusF || (statusF === 'flaky' ? isFlaky(c) : statusLabel(effectiveStatus(c)) === statusF)) &&
      (!groupF || (groupF === 'none' ? !c.group_ids.length : c.group_ids.includes(Number(groupF)))) &&
      (!needle || `${c.id} ${c.name} ${c.feature}`.toLowerCase().includes(needle)));
  }, [cases, q, inScope, statusF, groupF]);

  const stats = useMemo(() => {
    const count = (s: string) => cases.filter((c) => c.last_status === s).length;
    return {
      total: cases.length,
      automated: cases.filter((c) => c.automated).length,
      passed: count('Passed'),
      // passes the automation produced itself, not ones set by a manual correction
      passedAuto: cases.filter((c) => c.last_status === 'Passed' && !c.overridden).length,
      // a stopped run's Not Run counts as failed; a tester's reset to Not executed does not
      failed: count('Failed') + cases.filter((c) => c.last_status === 'Not Run' && !c.overridden).length,
      blocked: count('Blocked'),
      flaky: cases.filter(isFlaky).length,
    };
  }, [cases]);

  // Result summary for the selected module / story (everything when none is selected); ignores the search/result filters.
  const scopeLabel = [moduleF, storyCode].filter(Boolean).join(' · ') || 'all modules';
  const scope = useMemo(() => {
    const list = cases.filter(inScope);
    const count = (s: string) => list.filter((c) => c.last_status === s).length;
    const passed = count('Passed');
    const failed = count('Failed');
    const blocked = count('Blocked');
    return { total: list.length, passed, failed, blocked, other: list.length - passed - failed - blocked };
  }, [cases, inScope]);

  const selectedAutomated = cases.filter((c) => c.automated && !c.locked && selected.has(c.id)).map((c) => c.id);
  const lockedCount = cases.filter((c) => c.locked).length;
  const setLocked = async (ids: string[], locked: boolean) => {
    try {
      await api.setLocked(ids, locked);
      await refresh();
    } catch (e) { setError((e as Error).message); }
  };
  const allSelected = visible.length > 0 && visible.every((c) => selected.has(c.id));
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const busy = activeRunId !== null;
  // One run button: selected cases first, else the story / module chosen in the filters, else everything automated.
  const lockedNote = lockedCount ? `${lockedCount} locked case(s) are not included` : undefined;
  const storyRunIds = storyF ? cases.filter((c) => inScope(c) && c.automated && !c.locked).map((c) => c.id) : [];
  const runTarget: { label: string; opts: { ids?: string[]; module?: string }; title?: string } = selected.size
    ? {
        label: `▶ Run selected (${selectedAutomated.length}${selected.size > selectedAutomated.length ? ` of ${selected.size}` : ''})`,
        opts: { ids: selectedAutomated },
        title: selected.size > selectedAutomated.length ? `${selected.size - selectedAutomated.length} selected case(s) are locked or have no automation and will be skipped` : undefined,
      }
    : storyF
      ? { label: `▶ Run story: ${storyCode} (${storyRunIds.length})`, opts: { ids: storyRunIds }, title: `Automated, unlocked cases linked to ${storyCode}${moduleF ? ` in ${moduleF}` : ''}` }
    : moduleF
      ? { label: `▶ Run module: ${moduleF}`, opts: { module: moduleF }, title: lockedNote }
      : { label: '▶ Run all automated', opts: {}, title: lockedNote };

  return (
    <div className="app">
      <header>
        <div>
          <h1>{project.name}</h1>
          <p className="sub">{project.description || 'Test automation dashboard'}</p>
        </div>
        <div className="actions">
          {busy && <button className="btn danger" onClick={async () => { if (await confirmDialog({ title: `Stop run #${activeRunId}?`, message: 'The tests that are still running or waiting will not finish.', confirmLabel: 'Stop run', danger: true })) api.cancel().then(refresh); }}>Stop run #{activeRunId}</button>}
          <button className={'btn' + (isNew ? ' primary' : '')} onClick={() => setStarting(true)} title="Give the website, a login and your documents; Melon AI does the rest">🚀 Start testing</button>
          <button className={'btn' + (isNew ? '' : ' primary')} disabled={busy || (!!selected.size && !selectedAutomated.length) || (!selected.size && !!storyF && !storyRunIds.length)} onClick={() => start(runTarget.opts)} title={runTarget.title}>
            <AutoWidth>{busy ? 'Running…' : runTarget.label}</AutoWidth>
          </button>
          <label className="check"><input type="checkbox" checked={headed} onChange={(e) => setHeaded(e.target.checked)} disabled={busy} /> Show browser</label>
          <ImportCases onImported={refresh} />
          <ExportResults groups={groups} cases={cases} />
        </div>
      </header>

      {error && <div className="error-bar">{error}</div>}

      {tab === 'regression' ? (
        <section className="cards">
          <Card label="Regression cases" value={reg?.cases.length ?? 0} hint={reg ? `${reg.suite.members} in suite · ${reg.suite.runnable} runnable` : undefined} />
          <Card label="Passing (regression)" value={reg?.cases.filter((c) => c.status === 'Passed').length ?? 0} tone="pass" hint="latest regression result per case" />
          <Card label="Failing (regression)" value={reg?.cases.filter((c) => c.status === 'Failed').length ?? 0} tone="fail" />
          <Card label="Blocked (regression)" value={reg?.cases.filter((c) => c.status === 'Blocked').length ?? 0} hint="not counted as passed" />
          <Card label="Open issues" value={reg?.issues.filter((i) => i.status === 'Open').length ?? 0} hint={reg ? `${reg.issues.filter((i) => i.status !== 'Open').length} resolved / reclassified` : undefined} />
          <Card label="Regression runs" value={reg?.runs[0]?.reg_no ?? 0} hint={reg?.runs[0] ? `last: ${reg.runs[0].status}` : 'none yet'} />
        </section>
      ) : (
      <section className="cards">
        <Card label="Test cases" value={stats.total} />
        <Card label="Automated" value={stats.automated} hint={`${stats.total ? Math.round((stats.automated / stats.total) * 100) : 0}% coverage`} />
        <Card label="Passing (latest)" value={stats.passed} tone="pass"
          hint={`${stats.passedAuto} by automation${stats.passed > stats.passedAuto ? ` · ${stats.passed - stats.passedAuto} manual` : ''}`} />
        <Card label="Failing (latest)" value={stats.failed} tone="fail" />
        <Card label="Blocked (latest)" value={stats.blocked} hint="not counted as passed" />
        <Card label="🌀 Flaky" value={stats.flaky} tone={stats.flaky ? 'fail' : undefined} hint="pass ↔ fail 2+ times in the last 10 runs" />
        <Card label="Runs" value={runs.length} hint={runs[0] ? `last: ${runs[0].status}` : 'none yet'} />
      </section>
      )}

      <div className="tabbar" ref={setTabsEl}>
        <nav className="tabs">
          {TAB_GROUPS.map((g) => (
            <button key={g.id} className={(g.end ? 'tab-end' : '') + (group.id === g.id ? ' on' : '')} title={g.title} aria-label={g.title}
              onClick={() => setTab(lastInGroup[g.id] && g.tabs.some((t) => t[0] === lastInGroup[g.id]) ? lastInGroup[g.id] : g.tabs[0][0])}>
              {g.id === 'ai' && <Spark size={18} />} {g.label}
            </button>
          ))}
        </nav>
        {group.tabs.length > 1 && (
          <div className="subtabs" role="tablist">
            {group.tabs.map(([id, label, title]) => (
              <button key={id} role="tab" aria-selected={tab === id} className={'chip' + (tab === id ? ' on' : '')} title={title} onClick={() => setTab(id)}>{label}</button>
            ))}
          </div>
        )}
      </div>

      <div className={'tab-pane ' + slide} key={tab} ref={setPaneEl}>
      {tab === 'report' && <ReportPage refreshKey={runs[0]?.id + ':' + runs[0]?.status + ':' + cases.length} />}
      {tab === 'settings' && <SettingsPage />}
      {tab === 'ai' && <AiTerminal key={chatKey} onOpenSettings={onOpenAiSetup} />}
      {tab === 'shell' && <Suspense fallback={<p className="muted">Loading shell…</p>}><ShellPage /></Suspense>}
      {tab === 'data' && <TestDataPage />}
      {tab === 'knowledge' && <KnowledgePage key={knowledgeKey} />}
      {tab === 'stories' && <UserStoriesPage refreshKey={runs[0]?.id + ':' + runs[0]?.status + ':' + cases.map((c) => c.id + c.requirement_ids + c.last_status).join()} onOpenCase={(id) => { const c = cases.find((x) => x.id === id); if (c) setOpenCase(c); }} />}
      {tab === 'trash' && <TrashPage onChanged={refresh} />}
      {tab === 'e2e' && <E2EPage key="e2e" activeRunId={activeRunId} headed={headed} onStarted={(id) => { setActiveRunId(id); refresh(); }} />}
      {tab === 'sanity' && <E2EPage key="sanity" suite="sanity" activeRunId={activeRunId} headed={headed} onStarted={(id) => { setActiveRunId(id); refresh(); }} />}
      {tab === 'uam' && <UamPage activeRunId={activeRunId} headed={headed} onStarted={(id) => { setActiveRunId(id); refresh(); }} />}
      {tab === 'regression' && <RegressionPage activeRunId={activeRunId} headed={headed} onStarted={(id) => { setActiveRunId(id); refresh(); }} onChanged={refresh} onSummary={setReg} />}



      {tab === 'cases' && (
        <>
          <div className="filters">
            <SearchToggle placeholder="Search ID, name or feature…" value={q} onChange={setQ} />
            <select value={moduleF} onChange={(e) => setModuleF(e.target.value)}>
              <option value="">All modules</option>
              {modules.map((m) => <option key={m}>{m}</option>)}
            </select>
            <select value={storyCode} onChange={(e) => setStoryF(e.target.value)} title="Show every case linked to one user story / Jira ticket (Requirement IDs), whatever module it is filed under">
              <option value="">All stories</option>
              {stories.map((s) => <option key={s.code} value={s.code}>{s.code}{s.brdCode ? ` [${s.brdCode}]` : ''}{s.title ? ` ${s.title}` : ''} ({s.total})</option>)}
            </select>
            <select value={statusF} onChange={(e) => setStatusF(e.target.value)}>
              <option value="">All results</option>
              {statuses.map((s) => <option key={s}>{s}</option>)}
              <option value="flaky">🌀 Flaky</option>
            </select>
            <select value={groupF} onChange={(e) => setGroupF(e.target.value)} title="Show the cases of one group">
              <option value="">All groups</option>
              {groups.map((g) => <option key={g.id} value={String(g.id)}>{g.name}</option>)}
              <option value="none">In no group</option>
            </select>
            <button className="btn" onClick={() => setCreating(true)} title="Write a new test case in the dashboard">＋ New test case</button>
            <button className="btn" onClick={() => setGroupsOpen(true)} title="Create groups (e.g. Sprint 1) and put the selected cases in them">🏷 Groups{selected.size ? ` (${selected.size})` : ''}</button>
            {selected.size > 0 && <button className="btn" onClick={() => setLocked([...selected], true)} title={`Lock the ${selected.size} selected cases so they are left out of every run`} aria-label={`Lock ${selected.size} selected cases`}>🔒({selected.size})</button>}
            <span className="muted">{visible.length} of {cases.length}{lockedCount ? ` · 🔒 ${lockedCount} locked` : ''}</span>
            <span className="summary" title={`Latest results for ${scopeLabel} (${scope.total} cases)`}>
              <span className="badge s-passed">Passed {scope.passed}</span>
              <span className="badge s-failed">Failed {scope.failed}</span>
              <span className="badge s-blocked">Blocked {scope.blocked}</span>
              <span className="badge">Not executed {scope.other}</span>
            </span>
          </div>

          <div className="table-wrap fill-viewport" ref={setCasesWrap}>
            <table>
              <thead>
                <tr>
                  <th><input type="checkbox" checked={allSelected} disabled={!visible.length}
                    onChange={() => setSelected(allSelected ? new Set() : new Set(visible.map((c) => c.id)))} /></th>
                  <th>ID</th><th>Module / feature</th><th>Test case</th><th>Priority</th>
                  <th>Last result</th><th>Last run</th><th></th>
                </tr>
              </thead>
              <tbody>
                {visible.map((c) => (
                  <tr key={c.id} onClick={() => setOpenCase(c)} className={'click' + (c.locked ? ' locked' : '')}>
                    <td onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" checked={selected.has(c.id)} onChange={() => toggle(c.id)} title={c.locked ? 'Locked: not included in runs' : undefined} />
                    </td>
                    <td className="mono">{c.id}</td>
                    <td><div>{c.module}</div><div className="muted small">{c.feature}</div></td>
                    <td>{c.name}<GroupTags ids={c.group_ids} groups={groups} /></td>
                    <td><span className={'pri p-' + c.priority.toLowerCase()}>{c.priority}</span></td>
                    <td><Badge status={effectiveStatus(c)} />{isFlaky(c) && <span className="flaky" title={`Flaky: passed and failed in turn ${c.flips} times in the last 10 runs`}> 🌀</span>}{c.reg_status && <div className="muted small" title="Latest regression result (does not change the SIT result)">Reg #{c.reg_no}: {statusLabel(c.reg_status)}</div>}</td>
                    <td className="muted small">{fmtTime(c.last_run_at)}</td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <button className="icon" title={c.locked ? 'Locked: click to unlock' : 'Lock: leave this case out of runs'} onClick={() => setLocked([c.id], !c.locked)}>{c.locked ? '🔒' : '🔓'}</button>
                      {c.automated && !c.locked && <button className="icon" title="Run this test" disabled={busy} onClick={() => start({ ids: [c.id] })}>▶</button>}
                    </td>
                  </tr>
                ))}
                {!visible.length && <tr><td colSpan={8} className="empty">No test cases match.</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === 'runs' && (
        <div className="split">
          <div className="table-wrap">
            <table>
              <thead><tr><th>Run</th><th>Started</th><th>Scope</th><th>Status</th><th>Pass</th><th>Fail</th><th>Blocked</th><th>Duration</th><th>Rerun</th></tr></thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id} className={'click' + (openRun === r.id ? ' sel' : '')} onClick={() => setOpenRun(r.id)}>
                    <td className="mono">#{r.id}</td>
                    <td className="small">{fmtTime(r.started_at)}</td>
                    <td>{r.scope}{r.headed ? ' · headed' : ''}</td>
                    <td>
                      <Badge status={r.status} />
                      {r.review_status && <span className={'review-mark' + (r.review_status === 'running' || r.review_status === 'queued' ? ' busy' : '')}
                        title={r.review_status === 'running' ? 'Claude Code is reviewing this run' : r.review_status === 'queued' ? 'Review waiting to start' : `Auto-review ${r.review_status}: see the run panel`}>✦</span>}
                    </td>
                    <td>{r.passed}</td><td>{r.failed + r.not_run}</td><td>{r.blocked}</td>
                    <td className="small">{runDuration(r)}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {r.failed + r.blocked + r.not_run > 0 && r.status !== 'running' && (
                        <button className="btn small-btn" style={{ whiteSpace: 'nowrap' }} disabled={activeRunId !== null}
                          title="Run the failed and blocked cases of this run again, inside the same run (no new run, no extra count in the history)"
                          onClick={(e) => { e.stopPropagation(); rerun(r.id); }}aria-label="Rerun failed and blocked">↻</button>
                      )}
                    </td>
                  </tr>
                ))}
                {!runs.length && <tr><td colSpan={9} className="empty">No runs yet. Click “Run all automated”.</td></tr>}
              </tbody>
            </table>
          </div>
          {openRun && <RunPanel runId={openRun} live={activeRunId === openRun} onChanged={refresh} onClose={() => setOpenRun(null)} />}
        </div>
      )}

      {tab === 'bugs' && <IssuesPage cases={cases} refreshKey={runs[0]?.id + ':' + runs[0]?.status + ':' + cases.length} onChanged={refresh} onOpenCase={(id) => { const c = cases.find((x) => x.id === id); if (c) setOpenCase(c); }} />}
      </div>

      <ChatWidget hidden={tab === 'ai'} onExpand={() => setTab('ai')} onOpenSettings={onOpenAiSetup} />

      {starting && (
        <StartTesting onClose={() => setStarting(false)} onStarted={() => {
          setStarting(false); setIsNew(false);
          setChatKey((k) => k + 1); // remount when the Melon Chat is already open, so it shows the new chat
          setTab('ai');
        }} />
      )}

      {creating && (
        <div className="overlay" onClick={() => setCreating(false)}>
          <aside className="drawer" onClick={(e) => e.stopPropagation()}>
            <div className="panel-head"><h3>New test case</h3><button className="icon" onClick={() => setCreating(false)}>✕</button></div>
            <p className="muted small">It gets the next free ID. Add a Playwright test whose title starts with that ID to automate it.</p>
            <CaseEditor initial={caseFields({ module: moduleF })} modules={modules} onCancel={() => setCreating(false)}
              onSaved={async (id) => { setCreating(false); const c = await api.testCases(); setCases(c); setOpenCase(c.find((x) => x.id === id) ?? null); }} />
          </aside>
        </div>
      )}

      {groupsOpen && <GroupsDrawer groups={groups} cases={cases} selected={[...selected]} onChanged={refresh} onClose={() => setGroupsOpen(false)} />}

      {openCase &&<CaseDrawer tc={cases.find((c) => c.id === openCase.id) ?? openCase} modules={modules} groups={groups} busy={busy} onSaved={refresh} onSetLocked={(l) => setLocked([openCase.id], l)} onRun={() => start({ ids: [openCase.id] })} onTrashed={() => { setOpenCase(null); refresh(); }}
        onOpenRun={(id) => { setOpenCase(null); setOpenRun(id); setTab('runs'); }} onClose={() => setOpenCase(null)} />}
    </div>
  );
}

function Card({ label, value, hint, tone }: { label: string; value: number; hint?: string; tone?: 'pass' | 'fail' }) {
  return (
    <div className={'card' + (tone ? ' ' + tone : '')}>
      <div className="card-label">{label}</div>
      <div className="card-value">{value}</div>
      {hint && <div className="muted small">{hint}</div>}
    </div>
  );
}

function RunProgressBar({ p }: { p: RunProgress }) {
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  const mins = Math.max(1, Math.round(p.etaMs / 60_000));
  return (
    <div className="run-progress">
      <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={p.total} aria-valuenow={p.done}><span style={{ width: pct + '%' }} /></div>
      <div className="small"><b>{p.done}/{p.total}</b>{p.done < p.total && <> · about {mins} min left</>}{p.current.length > 0 && <span className="muted"> · now: <span className="mono">{p.current.join(', ')}</span></span>}</div>
    </div>
  );
}

function RunChangesBox({ c }: { c: RunChanges }) {
  if (c.previousRunId === null) return <p className="muted small">First run of its kind: nothing to compare with.</p>;
  const ids = (l: string[]) => l.map((id) => <span key={id} className="mono">{id} </span>);
  const none = !c.newlyFailing.length && !c.newlyFixed.length && !c.newCases.length && !c.slower.length;
  return (
    <div className="run-changes">
      <div className="small muted">Since run #{c.previousRunId}{none && ': no changes'}</div>
      {c.newlyFailing.length > 0 && <div>🔴 <b>Newly failing ({c.newlyFailing.length})</b> {ids(c.newlyFailing)}</div>}
      {c.newlyFixed.length > 0 && <div>🟢 <b>Newly fixed ({c.newlyFixed.length})</b> {ids(c.newlyFixed)}</div>}
      {c.newCases.length > 0 && <div>➕ <b>New cases ({c.newCases.length})</b> {ids(c.newCases)}</div>}
      {c.slower.length > 0 && <div>⏱ <b>Got slower ({c.slower.length})</b> {c.slower.map((s) => <span key={s.id} className="mono" title={`${fmtDur(s.was)} → ${fmtDur(s.now)}`}>{s.id} ({fmtDur(s.was)} → {fmtDur(s.now)}) </span>)}</div>}
    </div>
  );
}

function RunPanel({ runId, live, onChanged, onClose }: { runId: number; live: boolean; onChanged: () => void; onClose: () => void }) {
  const [run, setRun] = useState<RunDetail | null>(null);
  useEffect(() => {
    let stop = false;
    const load = () => api.run(runId).then((r) => !stop && setRun(r)).catch(() => {});
    load();
    const t = live ? setInterval(load, 2000) : undefined;
    return () => { stop = true; if (t) clearInterval(t); };
  }, [runId, live]);

  // One last fetch when a live run finishes, so final statuses show.
  useEffect(() => { if (!live) api.run(runId).then(setRun).catch(() => {}); }, [live, runId]);

  if (!run) return <aside className="panel">Loading…</aside>;
  return (
    <aside className="panel">
      <div className="panel-head">
        <h3>Run #{run.id} <Badge status={run.status} /></h3>
        <button className="icon" onClick={onClose}>✕</button>
      </div>
      <p className="muted small">{run.scope} · started {fmtTime(run.started_at)}</p>
      {run.progress && <RunProgressBar p={run.progress} />}
      {run.changes && <RunChangesBox c={run.changes} />}
      {run.error && <pre className="err">{run.error}</pre>}
      <table>
        <thead><tr><th>ID</th><th>Test case</th><th>Result</th><th>Time</th></tr></thead>
        <tbody>
          {run.results.map((r) => (
            <tr key={r.test_case_id}>
              <td className="mono">{r.test_case_id}</td>
              <td>
                {r.name}
                {r.error && <pre className={r.status === 'Blocked' ? 'blocked-note' : 'err'}>{r.status === 'Blocked' ? 'Blocked: ' : ''}{r.error}</pre>}
                {r.screenshot && <ShotLink file={r.screenshot} />}
                {r.trace && <TraceButton runId={run.id} caseId={r.test_case_id} />}
              </td>
              <td><Badge status={r.status} /></td>
              <td className="small">{fmtDur(r.duration_ms)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {(run.results.some((r) => r.status === 'Failed' || r.status === 'Not Run') || run.status === 'failed' || run.status === 'error') && <AutoReviewPanel runId={run.id} runStatus={run.status} onChanged={onChanged} />}
      <details>
        <summary>Console log</summary>
        <pre className="log">{run.log || '(empty)'}</pre>
      </details>
    </aside>
  );
}

function CaseDrawer({ tc, modules, groups, busy, onSaved, onSetLocked, onRun, onTrashed, onOpenRun, onClose }: {
  tc: TestCase; modules: string[]; groups: CaseGroup[]; busy: boolean; onSaved: () => void | Promise<void>; onSetLocked: (locked: boolean) => void; onRun: () => void; onTrashed: () => void; onOpenRun: (id: number) => void; onClose: () => void;
}) {
  const [history, setHistory] = useState<HistoryItem[]>([]);
  useEffect(() => { api.history(tc.id).then(setHistory).catch(() => {}); }, [tc.id, tc.last_run_id, tc.last_status]);

  const [editing, setEditing] = useState(false);
  const [editKey, setEditKey] = useState(0); // bumps the case history after a save
  useEffect(() => setEditing(false), [tc.id]);
  const [deleting, setDeleting] = useState(false);
  const [reason, setReason] = useState('');
  const [delErr, setDelErr] = useState<string | null>(null);
  const moveToTrash = async () => {
    setDelErr(null);
    try { await api.trashCase(tc.id, reason); onTrashed(); } catch (e) { setDelErr((e as Error).message); }
  };

  const Field = ({ label, text }: { label: string; text: string }) =>
    text ? <div className="field"><div className="field-label">{label}</div><div className="pre">{text}</div></div> : null;

  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <h3><span className="mono">{tc.id}</span> <Badge status={effectiveStatus(tc)} />{isFlaky(tc) && <span className="flaky" title={`Flaky: passed and failed in turn ${tc.flips} times in the last 10 runs`}> 🌀 flaky</span>}</h3>
          <button className="icon" onClick={onClose}>✕</button>
        </div>
        <h2>{tc.name}</h2>
        <p className="muted small">{tc.module} › {tc.feature} · Priority {tc.priority} · {tc.requirement_ids}<GroupTags ids={tc.group_ids ?? []} groups={groups} /></p>
        {tc.reg_status && <p className="muted small">Regression: <Badge status={tc.reg_status} /> in Regression #{tc.reg_no} (kept apart from this SIT result; see the Regression tab)</p>}
        {tc.locked
          ? <p className="note">🔒 Locked — this case is left out of every run.</p>
          : tc.automated
            ? <button className="btn primary" disabled={busy} onClick={onRun}>▶ Run this test</button>
            : <p className="note">No automation yet — this case is not covered by a Playwright spec.</p>}
        <button className="btn" onClick={() => onSetLocked(!tc.locked)}>{tc.locked ? '🔓 Unlock' : '🔒 Lock'}</button>{' '}
        {!editing && <><button className="btn" onClick={() => setEditing(true)} title="Edit the name, steps, expected result and other fields">✏ Edit</button>{' '}</>}

        {!deleting ? (
          <button className="btn danger" onClick={() => setDeleting(true)} title="Move this test case to the trash (it can be restored)">🗑 Delete</button>
        ) : (
          <div className="field">
            <div className="field-label">Reason for deleting {tc.id} (required)</div>
            <textarea rows={3} style={{ width: '100%' }} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Company Code is free text, nothing to verify" />
            <p className="muted small">The case moves to the Trash tab. Its ID stays reserved and it can be restored.</p>
            {delErr && <div className="error-bar">{delErr}</div>}
            <button className="btn danger" disabled={!reason.trim()} onClick={moveToTrash}>Move to trash</button>{' '}
            <button className="btn" onClick={() => { setDeleting(false); setReason(''); }}>Cancel</button>
          </div>
        )}

        {editing ? (
          <CaseEditor id={tc.id} initial={caseFields(tc)} modules={modules} onCancel={() => setEditing(false)}
            onSaved={async () => { setEditing(false); setEditKey((k) => k + 1); await onSaved(); }} />
        ) : <>
          <Field label="Description" text={tc.description} />
          <Field label="Pre-conditions" text={tc.preconditions} />
          <Field label="Environment" text={tc.environment} />
          <Field label="Test data" text={tc.test_data} />
          <Field label="Steps" text={tc.steps} />
          <Field label="Expected result" text={tc.expected} />
          <Field label="Defect IDs" text={tc.defect_ids} />
          <Field label="Notes / comments" text={tc.notes} />
          {tc.updated_at && <p className="muted small">Last edited {fmtTime(tc.updated_at)} · changes are listed in the case history below.</p>}
        </>}

        {tc.last_status && ['Passed', 'Failed', 'Blocked'].includes(tc.last_status) ? (
          <ResultEditor id={tc.id} status={tc.last_status} comment={tc.last_comment ?? (tc.last_status === 'Blocked' ? tc.last_error ?? '' : '')} overridden={!!tc.overridden} neverRun={!tc.last_run_id} onSaved={onSaved} />
        ) : !['Queued', 'Running'].includes(tc.last_status ?? '') && (
          <ResultEditor id={tc.id} status="Not Run" comment="" onSaved={onSaved} />
        )}

        <h4>Case history</h4>
        <p className="muted small">Permanent log: every run, bug or blocker opened, reopened or resolved, correction and note.</p>
        <Timeline id={tc.id} refreshKey={tc.last_run_id + ':' + tc.last_status + ':' + tc.overridden + ':' + editKey} onOpenRun={onOpenRun} />

        <h4>Execution history</h4>
        {history.length === 0 ? <p className="muted small">Never executed.</p> : (
          <table>
            <thead><tr><th>Run</th><th>When</th><th>Result</th><th>Time</th></tr></thead>
            <tbody>
              {history.map((h) => (
                <tr key={h.run_id} className="click" onClick={() => onOpenRun(h.run_id)}>
                  <td className="mono">#{h.run_id}</td>
                  <td className="small">{fmtTime(h.started_at)}</td>
                  <td><Badge status={h.status} /></td>
                  <td className="small">{fmtDur(h.duration_ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {history[0]?.error && <pre className={history[0].status === 'Blocked' ? 'blocked-note' : 'err'}>{history[0].status === 'Blocked' ? 'Blocked: ' : ''}{history[0].error}</pre>}
        {history[0]?.screenshot && <ShotLink file={history[0].screenshot} />}
        {history[0]?.trace && <TraceButton runId={history[0].run_id} caseId={tc.id} />}
      </aside>
    </div>
  );
}
