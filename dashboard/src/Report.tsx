import { useEffect, useState } from 'react';
import { api, Story, DailyReport, Readiness } from './api';
import { usePersisted } from './usePersisted';

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayStart = (s: string) => new Date(s + 'T00:00:00');

const VERDICT = { green: ['🟢', 'Go'], yellow: ['🟡', 'Go with risks'], red: ['🔴', 'No-go'] } as const;
const DOT = { green: '🟢', yellow: '🟡', red: '🔴' } as const;

/** Release readiness: one Go / No-go answer from the latest results (thresholds: Settings → Automation). */
function ReadinessCard({ refreshKey }: { refreshKey: string }) {
  const [r, setR] = useState<Readiness | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => { api.readiness().then(setR).catch((e) => setErr((e as Error).message)); }, [refreshKey]);
  if (err) return <p className="small fail-text">{err}</p>;
  if (!r) return null;
  const [icon, word] = VERDICT[r.verdict];
  return (
    <section className={'readiness r-' + r.verdict} aria-label="Release readiness">
      <div className="readiness-head">
        <span className="readiness-icon" aria-hidden>{icon}</span>
        <div><div className="readiness-word">{word}</div><div className="muted small">Release readiness · thresholds in Settings → Automation</div></div>
      </div>
      <ul>
        {r.checks.map((c) => (
          <li key={c.label}><span aria-label={c.level}>{DOT[c.level]}</span> <b>{c.label}</b>: {c.detail} {c.level !== 'green' && <span className="muted small">→ {c.where}</span>}</li>
        ))}
      </ul>
    </section>
  );
}

export default function ReportPage({ refreshKey }: { refreshKey: string }) {
  const [stories, setStories] = useState<Story[]>([]);
  const [picked, setPicked] = usePersisted<string[]>('report.codes', []);
  const [from, setFrom] = usePersisted<string>('report.from', ymd(new Date()));
  const [to, setTo] = usePersisted<string>('report.to', ymd(new Date()));
  const [mod, setMod] = usePersisted<string>('report.module', '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [report, setReport] = useState<DailyReport | null>(null);
  const [overall, setOverall] = useState('');
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState('');

  const load = () => api.stories().then(setStories).catch((e) => setErr((e as Error).message));
  useEffect(() => { load(); }, [refreshKey]);

  const modules = [...new Set(stories.flatMap((s) => s.modules))].sort();
  const shown = stories.filter((s) => !mod || s.modules.includes(mod));
  const codes = shown.map((s) => s.code);
  const sel = picked.filter((c) => stories.some((s) => s.code === c));
  const shownSel = codes.filter((c) => sel.includes(c));
  const toggle = (c: string) => setPicked(sel.includes(c) ? sel.filter((x) => x !== c) : [...sel, c]);
  const allOn = codes.length > 0 && shownSel.length === codes.length;

  const saveTitle = async (code: string, title: string) => {
    try { await api.saveStoryTitle(code, title); await load(); } catch (e) { setErr((e as Error).message); }
  };

  const generate = async () => {
    setBusy(true); setErr(null);
    try {
      const end = new Date(dayStart(to < from ? from : to).getTime() + 86_400_000);
      const r = await api.dailyReport(sel, dayStart(from).toISOString(), end.toISOString());
      setReport(r);
      setOverall(r.overall);
      setTexts(Object.fromEntries(r.stories.map((s) => [s.code, s.text])));
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  const copy = async (key: string, text: string) => {
    try { await navigator.clipboard.writeText(text); setCopied(key); setTimeout(() => setCopied(''), 1500); }
    catch { setErr('Could not copy. Select the text and copy it manually.'); }
  };
  const label = from === to ? from : `${from} to ${to}`;
  const everything = () => [`QA Update - ${label}`, overall, ...(report?.stories ?? []).map((s) => texts[s.code] ?? s.text)].filter(Boolean).join('\n\n');

  return (
    <div className="report">
      <ReadinessCard refreshKey={refreshKey} />
      <h2>QA Updates by user story</h2>
      <p className="muted small">Pick the requirements (user stories) to report on. It lists the counts, the bugs and the blockers from the latest results (your corrections included).</p>

      <div className="filters">
        <label className="small">From <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></label>
        <label className="small">To <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></label>
        <label className="small">Module <select value={mod} onChange={(e) => setMod(e.target.value)}>
          <option value="">All modules</option>
          {modules.map((m) => <option key={m} value={m}>{m}</option>)}
        </select></label>
        <button className="btn" onClick={() => { const t = ymd(new Date()); setFrom(t); setTo(t); }}>Today</button>
        <button className="btn" onClick={() => setPicked(allOn ? sel.filter((c) => !codes.includes(c)) : [...new Set([...sel, ...codes])])}>{allOn ? 'Clear shown' : 'Select all shown'}</button>
        <button className="btn primary" disabled={busy || !sel.length} onClick={generate}>{busy ? 'Writing…' : `Generate update (${sel.length} selected)`}</button>
      </div>
      {err && <p className="error">{err}</p>}

      <div className="table-wrap">
        <table>
          <thead><tr><th></th><th>Requirement</th><th>Module</th><th>User story title (optional)</th><th>Cases</th><th>Passed</th><th>Failed</th><th>Blocked</th><th>Not executed</th></tr></thead>
          <tbody>
            {shown.map((s) => (
              <tr key={s.code}>
                <td><input type="checkbox" checked={sel.includes(s.code)} onChange={() => toggle(s.code)} /></td>
                <td className="mono">{s.code}</td>
                <td>{s.modules.join(', ')}</td>
                <td><TitleEdit value={s.title} onSave={(t) => saveTitle(s.code, t)} /></td>
                <td>{s.total}</td><td>{s.passed}</td><td>{s.failed}</td><td>{s.blocked}</td><td>{s.notRun}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {report && (
        <div className="ai-box">
          <div className="bug-btns">
            <strong>Update for {label}</strong>
            <button className="btn primary" onClick={() => copy('all', everything())}>{copied === 'all' ? 'Copied ✓' : 'Copy everything'}</button>
          </div>
          <label className="field-label">Overall</label>
          <textarea rows={3} style={{ width: '100%' }} value={overall} onChange={(e) => setOverall(e.target.value)} />
          {report.stories.map((s) => (
            <div key={s.code}>
              <div className="bug-btns">
                <label className="field-label">{s.code}</label>
                <button className="btn" onClick={() => copy(s.code, texts[s.code] ?? '')}>{copied === s.code ? 'Copied ✓' : 'Copy'}</button>
              </div>
              <textarea rows={Math.min(14, Math.max(5, (texts[s.code] ?? '').split('\n').length + 1))} style={{ width: '100%' }}
                value={texts[s.code] ?? ''} onChange={(e) => setTexts({ ...texts, [s.code]: e.target.value })} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function TitleEdit({ value, onSave }: { value: string; onSave: (t: string) => void }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <input value={v} placeholder="e.g. As a user, I can reset my password" style={{ width: '100%' }}
      onChange={(e) => setV(e.target.value)} onBlur={() => v.trim() !== value && onSave(v)}
      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />
  );
}
