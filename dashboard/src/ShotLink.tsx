import { withProject } from './project';
import { api } from './api';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

/** A link that shows a failure screenshot in a modal on the dashboard instead of opening a new tab. */
export default function ShotLink({ file, label = 'View failure screenshot' }: { file: string; label?: string }) {
  const [open, setOpen] = useState(false);
  const src = withProject(`/artifacts/${file}`);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  return (
    <>
      <a href={src} onClick={(e) => { e.preventDefault(); setOpen(true); }}>{label}</a>
      {open && createPortal(
        <div className="shot-overlay" onClick={() => setOpen(false)}>
          <div className="shot-modal" role="dialog" aria-label="Screenshot" onClick={(e) => e.stopPropagation()}>
            <div className="shot-head"><b>Screenshot</b><button className="btn small-btn" onClick={() => setOpen(false)}>Close</button></div>
            <div className="shot-body"><img src={src} alt="Screenshot" /></div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

/** Opens Playwright's trace viewer (a window on this machine) for a failed result: every step, DOM snapshot, network call. */
export function TraceButton({ runId, caseId }: { runId: number; caseId: string }) {
  const [state, setState] = useState<'' | 'opening' | string>('');
  const open = async () => {
    setState('opening');
    try { await api.openTrace(runId, caseId); setState(''); } catch (e) { setState((e as Error).message); }
  };
  return (
    <span className="trace-btn">
      {' · '}<a href="#" onClick={(e) => { e.preventDefault(); open(); }} title="Open the Playwright trace: every step with the page as it was, console and network">🔍 {state === 'opening' ? 'Opening trace…' : 'Open trace'}</a>
      {state && state !== 'opening' && <span className="muted small"> {state}</span>}
    </span>
  );
}
