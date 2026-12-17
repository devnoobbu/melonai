import { forwardRef, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type TextareaHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';

// In-page spell check for the chat boxes (works in any window, no browser dictionary needed): misspelled words get a red wavy
// underline drawn by a mirror layer behind the textarea; right-click on one offers suggestions and "Add to dictionary".
// Nothing is ever corrected automatically. The dictionary (~550 KB) loads on first use.

type Speller = { correct(w: string): boolean; suggest(w: string): string[]; add(w: string): unknown };

let engine: Promise<Speller> | null = null;
function loadEngine(): Promise<Speller> {
  engine ??= Promise.all([
    import('nspell'),
    import('../../node_modules/dictionary-en/index.aff?raw'),
    import('../../node_modules/dictionary-en/index.dic?raw'),
  ]).then(([n, aff, dic]) => {
    const sp: Speller = n.default(aff.default, dic.default);
    for (const w of [...PROJECT_WORDS, ...readCustom()]) sp.add(w);
    return sp;
  });
  return engine;
}

// Words of this project that a general English dictionary does not know.
const PROJECT_WORDS = ['Melon', 'Playwright', 'SSO', 'dashboard', 'sqlite', 'regex', 'localhost', 'backend', 'frontend', 'config', 'repo', 'UI', 'API', 'QA', 'BRD', 'RTM', 'spec', 'specs', 'tsx', 'Vite', 'Jira', 'xlsx', 'PDF'];
const CUSTOM_KEY = 'ai-spell-custom-words';
const readCustom = (): string[] => { try { return JSON.parse(localStorage.getItem(CUSTOM_KEY) || '[]'); } catch { return []; } };

type Miss = { start: number; end: number; word: string };

// Only plain prose words are checked: file names, paths, ids (TC-12), camelCase, ALL CAPS and e-mails are skipped.
function findMisspelled(text: string, sp: Speller): Miss[] {
  const out: Miss[] = [];
  const re = /\p{L}[\p{L}'’]*/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let word = m[0].replace(/['’]+$/, '');
    const start = m.index, end = start + word.length;
    if (word.length < 2) continue;
    const prev = text[start - 1] ?? '', next = text[end] ?? '', after = text[end + 1] ?? '';
    if (/[\d_/\\.@#:$%]/.test(prev)) continue;
    if (/[\d_/\\@]/.test(next) || (next === '.' && /[\p{L}\d]/u.test(after)) || (next === '-' && /\d/.test(after))) continue;
    if (prev === '-' && /\d/.test(text[start - 2] ?? '')) continue;
    if (word === word.toUpperCase() || /\p{Ll}\p{Lu}/u.test(word.slice(1))) continue;
    word = word.replace(/’/g, "'");
    if (!isCorrect(sp, word)) out.push({ start, end, word });
  }
  return out;
}

// The text is checked again on every keystroke; looking each word up once keeps that cheap even for a long paste.
const known = new WeakMap<Speller, Map<string, boolean>>();
function isCorrect(sp: Speller, word: string) {
  let m = known.get(sp);
  if (!m) known.set(sp, (m = new Map()));
  let ok = m.get(word);
  if (ok === undefined) {
    ok = sp.correct(word) || sp.correct(word.toLowerCase());
    if (m.size > 50_000) m.clear();
    m.set(word, ok);
  }
  return ok;
}

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'onChange' | 'value'> & { value: string; onText: (v: string) => void };

export const SpellTextarea = forwardRef<HTMLTextAreaElement, Props>(function SpellTextarea({ value, onText, ...rest }, fwd) {
  const ta = useRef<HTMLTextAreaElement | null>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [sp, setSp] = useState<Speller | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; miss: Miss; sugg: string[] } | null>(null);
  const [ver, setVer] = useState(0);

  useEffect(() => { let on = true; loadEngine().then((s) => on && setSp(s)).catch(() => {}); return () => { on = false; }; }, []);

  // Checked on a deferred copy of the text: a keystroke shows at once; the underlines follow when the browser is free.
  const checked = useDeferredValue(value);
  const found = useMemo(() => (sp ? findMisspelled(checked, sp) : []), [sp, checked, ver]);
  const misses = checked === value ? found : [];

  // Keep the mirror the same size and scroll position as the textarea (it loses the scrollbar width, so wrapping matches).
  const sync = () => {
    const t = ta.current, mi = mirror.current, inn = inner.current;
    if (!t || !mi || !inn) return;
    mi.style.right = `${t.offsetWidth - t.clientWidth - 2 * t.clientLeft}px`;
    inn.style.transform = `translateY(${-t.scrollTop}px)`;
  };
  useLayoutEffect(sync);
  useEffect(() => {
    const t = ta.current;
    if (!t || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(t);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('mousedown', close);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', key);
    window.addEventListener('wheel', close, { passive: true });
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('blur', close); window.removeEventListener('resize', close); window.removeEventListener('keydown', key); window.removeEventListener('wheel', close); };
  }, [menu]);

  function onContextMenu(e: React.MouseEvent<HTMLTextAreaElement>) {
    rest.onContextMenu?.(e);
    if (!sp || !inner.current) return;
    const spans = inner.current.querySelectorAll<HTMLElement>('[data-miss]');
    for (const s of spans) {
      for (const r of s.getClientRects()) {
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
          e.preventDefault();
          const miss = misses[Number(s.dataset.miss)];
          if (!miss) return;
          const sugg = sp.suggest(miss.word).slice(0, 5);
          setMenu({ x: Math.min(e.clientX, window.innerWidth - 220), y: Math.min(e.clientY, window.innerHeight - 40 - 30 * (sugg.length + 1)), miss, sugg });
          return;
        }
      }
    }
  }

  function replaceWith(miss: Miss, text: string) {
    const next = value.slice(0, miss.start) + text + value.slice(miss.end);
    onText(next);
    setMenu(null);
    const caret = miss.start + text.length;
    requestAnimationFrame(() => { ta.current?.focus(); ta.current?.setSelectionRange(caret, caret); });
  }

  function addWord(word: string) {
    sp?.add(word);
    if (sp) known.get(sp)?.clear();
    localStorage.setItem(CUSTOM_KEY, JSON.stringify([...new Set([...readCustom(), word])]));
    setVer((v) => v + 1);
    setMenu(null);
    ta.current?.focus();
  }

  const parts: React.ReactNode[] = [];
  let at = 0;
  misses.forEach((m, i) => {
    if (m.start > at) parts.push(value.slice(at, m.start));
    parts.push(<span key={i} data-miss={i} className="spell-miss">{value.slice(m.start, m.end)}</span>);
    at = m.end;
  });
  parts.push(value.slice(at));

  return (
    <div className="spell-wrap">
      <div className="spell-mirror" ref={mirror} aria-hidden="true"><div ref={inner} className="spell-inner">{parts}{'​'}</div></div>
      <textarea
        {...rest}
        ref={(el) => { ta.current = el; if (typeof fwd === 'function') fwd(el); else if (fwd) fwd.current = el; }}
        spellCheck={false}
        value={value}
        onChange={(e) => onText(e.target.value)}
        onScroll={(e) => { sync(); rest.onScroll?.(e); }}
        onContextMenu={onContextMenu}
      />
      {menu && createPortal(
        <div className="spell-menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }} onContextMenu={(e) => e.preventDefault()}>
          {menu.sugg.length ? menu.sugg.map((s) => <button key={s} type="button" className="spell-sugg" onClick={() => replaceWith(menu.miss, s)}>{s}</button>) : <div className="spell-none">No suggestions</div>}
          <div className="spell-sep" />
          <button type="button" onClick={() => addWord(menu.miss.word)}>Add “{menu.miss.word}” to dictionary</button>
        </div>,
        document.body,
      )}
    </div>
  );
});
