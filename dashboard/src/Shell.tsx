import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { confirmDialog } from './Dialog';

// A real PowerShell in the project folder (server/shell.ts). The shell keeps running when you switch tabs;
// coming back re-attaches to it with its recent output.

const post = (url: string, body?: unknown) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

const QUICK = ['git status', 'git pull', 'git push', 'git log --oneline -10'];

function themeFromCss() {
  const v = (n: string) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  return { background: v('--surface'), foreground: v('--text'), cursor: v('--brand'), cursorAccent: v('--surface'), selectionBackground: v('--info-bg') };
}

export default function ShellPage() {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const [id, setId] = useState<string | null>(null);
  const [state, setState] = useState<'connecting' | 'running' | 'exited' | 'error'>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0); // bump to start a fresh shell

  useEffect(() => {
    const term = new Terminal({ fontFamily: "Consolas, 'Cascadia Mono', ui-monospace, monospace", fontSize: 13, cursorBlink: true, scrollback: 5000, theme: themeFromCss() });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current!);
    fit.fit();
    termRef.current = term;

    const dark = matchMedia('(prefers-color-scheme: dark)');
    const retheme = () => { term.options.theme = themeFromCss(); };
    dark.addEventListener('change', retheme);

    let es: EventSource | null = null;
    let sid: string | null = null;
    let closed = false;

    // Keystrokes are sent one request at a time so they never arrive out of order.
    let pending = '';
    let sending = false;
    const flush = async () => {
      if (sending || !pending || !sid) return;
      sending = true;
      const data = pending; pending = '';
      try { await post(`/api/shell/${sid}/input`, { data }); } catch { /* shown by the stream state */ }
      sending = false;
      flush();
    };
    const onData = term.onData((d) => { pending += d; flush(); });

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        fit.fit();
        if (sid) post(`/api/shell/${sid}/resize`, { cols: term.cols, rows: term.rows }).catch(() => {});
      }, 80);
    });
    ro.observe(host.current!);

    (async () => {
      try {
        const listRes = await fetch('/api/shell');
        if (listRes.status === 404) throw new Error('The QA API does not have the shell yet. Restart it (Ctrl+C, then "npm run dashboard") and refresh.');
        if (!listRes.ok) throw new Error((await listRes.json().catch(() => ({}))).error ?? listRes.statusText);
        const list: { id: string }[] = await listRes.json();
        if (generation === 0 && list.length) sid = list[0].id;
        else {
          const r = await post('/api/shell', { cols: term.cols, rows: term.rows });
          const body = await r.json();
          if (!r.ok) throw new Error(body.error ?? r.statusText);
          sid = body.id;
        }
        if (closed) return;
        setId(sid);
        post(`/api/shell/${sid}/resize`, { cols: term.cols, rows: term.rows }).catch(() => {});
        es = new EventSource(`/api/shell/${sid}/stream`);
        es.addEventListener('out', (e) => term.write(JSON.parse((e as MessageEvent).data)));
        es.addEventListener('exit', (e) => {
          setState('exited');
          term.write(`\r\n\x1b[2m[shell exited with code ${(e as MessageEvent).data}]\x1b[0m\r\n`);
          es?.close();
        });
        es.onopen = () => { setState('running'); setError(null); };
        es.onerror = () => { if (es?.readyState === EventSource.CLOSED) { setState('error'); setError('Lost the connection to the shell. Start a new one.'); } };
        term.focus();
      } catch (e) {
        if (!closed) { setState('error'); setError((e as Error).message); }
      }
    })();

    return () => {
      closed = true;
      es?.close();
      ro.disconnect();
      clearTimeout(resizeTimer);
      onData.dispose();
      dark.removeEventListener('change', retheme);
      term.dispose();
      termRef.current = null;
    };
  }, [generation]);

  const run = (cmd: string) => {
    if (!id || state !== 'running') return;
    post(`/api/shell/${id}/input`, { data: cmd + '\r' }).catch(() => {});
    termRef.current?.focus();
  };

  const restart = async () => {
    if (id && state === 'running' && !(await confirmDialog({ title: 'Close this shell and start a new one?', message: 'Anything still running in it is stopped.', confirmLabel: 'Restart shell', danger: true }))) return;
    if (id) await fetch(`/api/shell/${id}`, { method: 'DELETE' }).catch(() => {});
    setId(null); setState('connecting'); setGeneration((g) => g + 1);
  };

  return (
    <div className="shell-page">
      <div className="filters">
        {QUICK.map((c) => <button key={c} className="btn" disabled={state !== 'running'} onClick={() => run(c)}><span className="mono">{c}</span></button>)}
        <span className="muted small">PowerShell in the project folder · {state === 'running' ? 'connected' : state}</span>
        <button className="btn" style={{ marginLeft: 'auto' }} onClick={restart}>↻ New shell</button>
      </div>
      {error && <div className="error-bar">{error}</div>}
      <div className="shell-box"><div ref={host} className="shell-host" /></div>
      <p className="muted small">Runs any command as you on this PC. The shell keeps running when you switch tabs, and closes when the QA API restarts.</p>
    </div>
  );
}
