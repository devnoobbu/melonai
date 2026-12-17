import { useLayoutEffect } from 'react';
import { FILL_GUTTER } from './useFillViewport';

/* Let the page scroll only until the tab bar reaches the top of the window (header and KPI cards scroll away, the tabs
   stay). The tab pane gets a fixed height of "window minus tab bar" via --pane-h (styles.css) and scrolls inside
   itself when its content is longer. A wheel-down over the pane first scrolls the page up to that limit, so the header
   does not stay in view while the content moves underneath it. */
export function useScrollLimit(tabs: HTMLElement | null, pane: HTMLElement | null) {
  useLayoutEffect(() => {
    if (!tabs) return;
    const app = tabs.parentElement!;
    const fit = () => {
      const below = tabs.offsetHeight + parseFloat(getComputedStyle(tabs).marginBottom || '0');
      app.style.setProperty('--pane-h', `${Math.round(window.innerHeight - below - FILL_GUTTER)}px`);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(tabs);
    window.addEventListener('resize', fit);
    return () => { ro.disconnect(); window.removeEventListener('resize', fit); };
  }, [tabs]);

  useLayoutEffect(() => {
    if (!tabs || !pane) return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY <= 0 || e.ctrlKey) return;
      const limit = tabs.getBoundingClientRect().top + window.scrollY;
      if (window.scrollY >= limit - 1) return;
      e.preventDefault();
      window.scrollBy({ top: e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY });
    };
    pane.addEventListener('wheel', onWheel, { passive: false });
    return () => pane.removeEventListener('wheel', onWheel);
  }, [tabs, pane]);
}
