import { useLayoutEffect } from 'react';

/* Stretch an element from wherever its top currently is down to the bottom of the window, so its end is always on
   screen and scrolling the page down (past the header) grows it, up to a full viewport. Sets --fill-h on the element;
   give it the `fill-viewport` class so the page ends right under it (styles.css). */
export const FILL_GUTTER = 16; // keep in sync with the .fill-viewport rules in styles.css

export function useFillViewport(el: HTMLElement | null) {
  useLayoutEffect(() => {
    if (!el) return;
    let frame = 0;
    const fit = () => {
      frame = 0;
      const top = Math.max(el.getBoundingClientRect().top, FILL_GUTTER);
      el.style.setProperty('--fill-h', `${Math.round(window.innerHeight - top - FILL_GUTTER)}px`);
    };
    const queue = () => { if (!frame) frame = requestAnimationFrame(fit); };
    fit();
    window.addEventListener('scroll', queue, { passive: true });
    window.addEventListener('resize', queue);
    return () => { cancelAnimationFrame(frame); window.removeEventListener('scroll', queue); window.removeEventListener('resize', queue); };
  }, [el]);
}
