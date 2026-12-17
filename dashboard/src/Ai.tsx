import { useEffect, useState } from 'react';
import { api, AiAnalysis, AiSettings } from './api';

const RESULT_FOR: Record<string, string | undefined> = { Bug: 'Failed', Blocked: 'Blocked' };

async function copy(text: string) {
  try { await navigator.clipboard.writeText(text); } catch { /* clipboard unavailable */ }
}

/** "Ask AI": a second opinion on a Failed / Blocked case. Nothing is saved until the tester applies it and presses Save. */
export function AiAssist({ id, onApply }: { id: string; onApply: (comment: string, status?: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [res, setRes] = useState<AiAnalysis | null>(null);
  useEffect(() => { setRes(null); setErr(null); }, [id]);

  const ask = async () => {
    setBusy(true); setErr(null);
    try { setRes(await api.aiAnalyse(id)); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const status = res ? RESULT_FOR[res.verdict] : undefined;

  return (
    <div className="ai-box">
      <div className="bug-field-head">
        <span className="field-label">✨ AI assistant</span>
        <button className="btn small-btn" disabled={busy} onClick={ask}>{busy ? 'Thinking…' : res ? 'Ask again' : 'Analyse bug / blocked'}</button>
      </div>
      {err && <p className="small" style={{ color: 'var(--fail)' }}>{err}</p>}
      {res && (
        <div className="ai-result">
          <p>
            <span className={'badge s-' + (res.verdict === 'Bug' ? 'failed' : res.verdict === 'Blocked' ? 'blocked' : 'not-run')}>{res.verdict}</span>{' '}
            <span className="muted small">confidence: {res.confidence || '—'} · {res.model}{res.usedScreenshot ? ' · screenshot read' : ''}</span>
          </p>
          <p>{res.reasoning}</p>
          {res.evidence.length > 0 && <ul>{res.evidence.map((e, i) => <li key={i}>{e}</li>)}</ul>}
          {res.suggestedComment && (
            <>
              <div className="field-label">Suggested comment</div>
              <div className="pre">{res.suggestedComment}</div>
              <div className="bug-btns" style={{ marginTop: 6 }}>
                <button className="btn small-btn" onClick={() => onApply(res.suggestedComment)}>Use comment</button>
                {status && <button className="btn small-btn primary" onClick={() => onApply(res.suggestedComment, status)}>Use comment + set {status}</button>}
              </div>
              <p className="muted small">This only fills the form above — review it, then press Save.</p>
            </>
          )}
          {res.ticket && (
            <>
              <div className="field-label" style={{ marginTop: 10 }}>Improved ticket</div>
              <div className="pre"><b>{res.ticket.title}</b>{'\n\n'}{res.ticket.description}{'\n\nSteps:\n'}{res.ticket.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}{'\n\nExpected: '}{res.ticket.expected}{'\nActual: '}{res.ticket.actual}</div>
              <div className="bug-btns" style={{ marginTop: 6 }}>
                <button className="btn small-btn" onClick={() => copy(res.ticket!.title)}>Copy title</button>
                <button className="btn small-btn" onClick={() => copy(`Bug Description: ${res.ticket!.description}\nTest Steps:\n${res.ticket!.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n\nExpected Result: ${res.ticket!.expected}\nActual Result: ${res.ticket!.actual}`)}>Copy body</button>
              </div>
            </>
          )}
          {res.nextSteps.length > 0 && (
            <>
              <div className="field-label" style={{ marginTop: 10 }}>Next steps</div>
              <ul>{res.nextSteps.map((s, i) => <li key={i}>{s}</li>)}</ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export default function AiSettingsPanel() {
  const [s, setS] = useState<AiSettings | null>(null);
  const [key, setKey] = useState('');
  const [model, setModel] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => api.aiSettings().then((x) => { setS(x); setModel(x.model); }).catch((e) => setMsg({ ok: false, text: e.message }));
  useEffect(() => { load(); }, []);

  const run = async (fn: () => Promise<string>) => {
    setBusy(true); setMsg(null);
    try { setMsg({ ok: true, text: await fn() }); } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };
  const save = () => run(async () => {
    setS(await api.saveAiSettings({ apiKey: key || undefined, model }));
    setKey('');
    return 'Saved to the .env file.';
  });
  const test = () => run(async () => {
    const r = await api.testAi();
    return `Connection works (model ${r.model}).`;
  });
  const clearKey = () => run(async () => {
    setS(await api.saveAiSettings({ clearKey: true }));
    return 'API key removed from the .env file.';
  });

  if (!s) return <p className="muted">Loading…</p>;
  return (
    <div className="settings">
      <p className="muted">
        Adds an “Analyse bug / blocked” button on the Bugs and Blocked pages and in each test case. It reads the test case, the failure, the screenshot and the
        case history, then suggests whether it is a real bug or blocked, a comment, and a cleaner ticket. Values are stored in the <code>.env</code> file
        (<code>OPENAI_API_KEY</code>, <code>OPENAI_MODEL</code>) — you can also edit that file by hand.
      </p>
      <div className="bug-field">
        <div className="field-label">API key {s.configured ? <span className="badge s-passed">configured {s.keyHint}</span> : <span className="badge s-not-run">not set</span>}</div>
        <input type="password" autoComplete="off" placeholder={s.configured ? 'Leave empty to keep the current key' : 'sk-…'} value={key} onChange={(e) => setKey(e.target.value)} disabled={busy} />
      </div>
      <div className="bug-field">
        <div className="field-label">Model</div>
        <input list="ai-models" placeholder={s.defaultModel} value={model} onChange={(e) => setModel(e.target.value)} disabled={busy} />
        <datalist id="ai-models">
          {['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-5', 'gpt-5-mini', 'o4-mini'].map((m) => <option key={m} value={m} />)}
        </datalist>
        <p className="muted small">Any chat model your OpenAI account can use. Pick one that accepts images if you want screenshots read. Empty = {s.defaultModel}.</p>
      </div>
      <div className="bug-btns" style={{ marginTop: 12 }}>
        <button className="btn primary" disabled={busy || (!key && model === s.model)} onClick={save}>Save</button>
        <button className="btn" disabled={busy || !s.configured} onClick={test}>Test connection</button>
        {s.configured && <button className="btn danger" disabled={busy} onClick={clearKey}>Remove key</button>}
      </div>
      {msg && <p className="small" style={{ color: msg.ok ? 'var(--pass)' : 'var(--fail)' }}>{msg.text}</p>}
      <p className="muted small">
        Privacy: when you press Analyse, the test case text, failure message, case history and the failure screenshot are sent to OpenAI. The key is kept on this
        machine only and is never shown in the browser again after saving.
      </p>
    </div>
  );
}
