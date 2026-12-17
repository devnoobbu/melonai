import { ReactNode, useLayoutEffect, useRef, useState } from 'react';

// Wraps changing text (e.g. a button label) so its width animates to the new size instead of jumping.
export default function AutoWidth({ children }: { children: ReactNode }) {
  const inner = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState<number>();
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    const measure = () => setWidth(el.offsetWidth);
    measure();
    const ro = new ResizeObserver(measure); // fonts loading late, etc.
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <span className="auto-width" style={{ width }}>
      <span ref={inner}>{children}</span>
    </span>
  );
}
