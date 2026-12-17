import { withProject } from './project';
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
