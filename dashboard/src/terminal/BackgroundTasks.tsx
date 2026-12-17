import { useEffect, useState } from 'react';
import { BgTask } from './client';

const TYPE_LABEL: Record<string, string> = { local_bash: 'command', local_agent: 'agent', remote_agent: 'remote agent' };

function elapsed(from: string, now: number) {
  const s = Math.max(0, Math.round((now - Date.parse(from)) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

/**
 * Shown while Claude's reply is finished but work it started in the background (tests, builds, agents) is still running,
 * so the user knows the job is not done yet and that a new message now would run alongside it.
 */
export function BackgroundTasks({ tasks, canSend, onStop, onStopAll, onSendAnyway }: {
  tasks: BgTask[]; canSend: boolean;
  onStop: (id: string) => Promise<unknown>; onStopAll: () => Promise<unknown>; onSendAnyway: () => void;
}) {
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const run = async (key: string, fn: () => Promise<unknown>) => { setBusy(key); try { await fn(); } finally { setBusy(null); } };
  return (
    <div className="bg-work" role="status">
      <div className="bg-head">
        <span className="spinner" />
        <b>Not finished yet — {tasks.length} task{tasks.length === 1 ? ' is' : 's are'} still running in the background</b>
      </div>
      <ul className="bg-list">
        {tasks.map((t) => (
          <li key={t.id}>
            <span className="bg-desc">{t.description}</span>
            <span className="muted small">{TYPE_LABEL[t.type] ?? (t.type || 'task')} · {elapsed(t.startedAt, now)}</span>
            <button className="btn small-btn" disabled={!!busy} onClick={() => run(t.id, () => onStop(t.id))}>{busy === t.id ? 'Stopping…' : 'Stop'}</button>
          </li>
        ))}
      </ul>
      <p className="small bg-hint">
        Claude reports here when this work ends, and the status changes to <b>Ready</b>. Until then, a new message runs alongside it and may interfere (e.g. edits while tests run).
      </p>
      <div className="bug-btns">
        {tasks.length > 1 && <button className="btn danger small-btn" disabled={!!busy} onClick={() => run('all', onStopAll)}>{busy === 'all' ? 'Stopping…' : 'Stop all'}</button>}
        <button className="btn small-btn" disabled={!canSend} title={canSend ? 'Send the message you typed now, while the background work continues' : 'Type a message first'} onClick={onSendAnyway}>Send my message anyway</button>
      </div>
    </div>
  );
}
