import { ReactNode, useEffect, useRef, useState } from 'react';

// Animated expand/collapse (height + fade, see .collapse in styles.css). Children mount when opening and unmount
// once the close animation ends, so collapsed content costs nothing.
const MS = 300;

export function Collapse({ open, children, className = '' }: { open: boolean; children: ReactNode; className?: string }) {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(open);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    clearTimeout(timer.current);
    if (open) {
      setMounted(true);
      // Two frames: the first paints the closed state, the second starts the transition from it.
      let raf = requestAnimationFrame(() => { raf = requestAnimationFrame(() => setShown(true)); });
      return () => cancelAnimationFrame(raf);
    }
    setShown(false);
    timer.current = window.setTimeout(() => setMounted(false), MS + 50);
  }, [open]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <div className={`collapse${shown ? ' open' : ''}${className ? ` ${className}` : ''}`} inert={!open}>
      <div className="collapse-inner">{mounted && children}</div>
    </div>
  );
}
