// The open conversation, loaded in pages: the newest PAGE items first, older ones on request (OLDER_PAGE at a time,
// cursor = the id of the oldest loaded item). Streamed text is buffered and applied once per frame, so a fast reply
// does not re-render the chat for every token. Recently opened chats are cached for quick switching.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ai, Conversation, Item } from './client';

export const PAGE = 50;
export const OLDER_PAGE = 100;
const CACHE_MAX = 8;

export interface OlderState { expanded: boolean; loading: boolean; error: string | null }
const COLLAPSED: OlderState = { expanded: false, loading: false, error: null };

/** Newest page from the server over what is already on screen: keeps the older items loaded before it. */
export function mergeLatest(cur: Conversation, fresh: Conversation): Conversation {
  const first = fresh.items[0]?.id;
  const k = first ? cur.items.findIndex((i) => i.id === first) : -1;
  if (k < 0) return fresh;
  return { ...fresh, items: [...cur.items.slice(0, k), ...fresh.items], olderCount: cur.olderCount };
}

/** Older items in front of the loaded ones (any already shown are skipped). */
export function prependOlder(cur: Conversation, page: { items: Item[]; olderCount?: number }): Conversation {
  const have = new Set(cur.items.map((i) => i.id));
  return { ...cur, items: [...page.items.filter((i) => !have.has(i.id)), ...cur.items], olderCount: page.olderCount ?? 0 };
}

export function hasItem(items: Item[], id: string) {
  for (let k = items.length - 1; k >= 0; k--) if (items[k].id === id) return true;
  return false;
}

/** Change one item; it is almost always near the end, so search from there. */
export function updateItem(items: Item[], id: string, fn: (i: Item) => Item): Item[] {
  for (let k = items.length - 1; k >= 0; k--) {
    if (items[k].id !== id) continue;
    const next = items.slice();
    next[k] = fn(items[k]);
    return next;
  }
  return items;
}

export function useConversation({ onMissing, onError }: { onMissing: () => void; onError: (m: string) => void }) {
  const [conv, setConvState] = useState<Conversation | null>(null);
  const [older, setOlder] = useState<OlderState>(COLLAPSED);
  const convRef = useRef(conv);
  convRef.current = conv;
  const olderRef = useRef(older);
  olderRef.current = older;
  const want = useRef<string | null>(null);
  const cache = useRef(new Map<string, { conv: Conversation; older: OlderState }>());
  const cb = useRef({ onMissing, onError });
  cb.current = { onMissing, onError };

  // ---- streamed text: buffered per item, flushed once per animation frame ----
  const deltas = useRef(new Map<string, string>());
  const frame = useRef<number | null>(null);
  const flush = useCallback(() => {
    if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null; }
    if (!deltas.current.size) return;
    const d = deltas.current;
    deltas.current = new Map();
    setConvState((c) => {
      if (!c) return c;
      let items = c.items;
      for (const [id, text] of d) items = updateItem(items, id, (i) => (i.kind === 'assistant' ? { ...i, text: i.text + text } : i));
      return items === c.items ? c : { ...c, items };
    });
  }, []);
  const pushDelta = useCallback((itemId: string, text: string) => {
    deltas.current.set(itemId, (deltas.current.get(itemId) ?? '') + text);
    if (frame.current === null) frame.current = requestAnimationFrame(() => { frame.current = null; flush(); });
  }, [flush]);
  useEffect(() => () => { if (frame.current !== null) cancelAnimationFrame(frame.current); }, []);

  /** Every other change goes after the buffered text, so the order of events is kept. */
  const setConv = useCallback((fn: Conversation | null | ((c: Conversation | null) => Conversation | null)) => { flush(); setConvState(fn); }, [flush]);

  // remember the last few chats (with their loaded pages) for quick switching
  useEffect(() => {
    if (!conv) return;
    cache.current.delete(conv.id);
    cache.current.set(conv.id, { conv, older });
    while (cache.current.size > CACHE_MAX) cache.current.delete(cache.current.keys().next().value!);
  }, [conv, older]);

  const load = useCallback(async (id: string | null) => {
    want.current = id;
    deltas.current.clear();
    if (!id) { setConvState(null); setOlder(COLLAPSED); return; }
    if (convRef.current?.id !== id) {
      const hit = cache.current.get(id);
      setConvState(hit?.conv ?? null);
      setOlder(hit ? { ...hit.older, loading: false, error: null } : COLLAPSED);
    }
    try {
      const fresh = await ai.conversation(id, { limit: PAGE });
      if (want.current !== id) return; // the user opened another chat meanwhile
      deltas.current.clear(); // the server copy already holds any text still buffered
      setConvState((c) => (c && c.id === id ? mergeLatest(c, fresh) : fresh));
    } catch (e) {
      if (want.current !== id) return;
      if ((e as any).status === 404) { setConvState(null); cb.current.onMissing(); } else cb.current.onError((e as Error).message);
    }
  }, []);

  const loadOlder = useCallback(async () => {
    const c = convRef.current;
    if (!c || !c.olderCount || olderRef.current.loading || !c.items.length) return;
    setOlder((o) => ({ ...o, expanded: true, loading: true, error: null }));
    olderRef.current = { ...olderRef.current, loading: true };
    try {
      const p = await ai.conversation(c.id, { limit: OLDER_PAGE, before: c.items[0].id });
      if (want.current !== c.id) return;
      setConv((cur) => (cur && cur.id === c.id ? prependOlder(cur, p) : cur));
      setOlder((o) => ({ ...o, loading: false }));
    } catch (e) {
      if (want.current === c.id) setOlder((o) => ({ ...o, loading: false, error: (e as Error).message }));
    }
  }, [setConv]);

  /** Hide the older history again: they stay on the server; only the newest page is kept in memory. */
  const collapse = useCallback(() => {
    setConv((c) => (c && c.items.length > PAGE ? { ...c, items: c.items.slice(-PAGE), olderCount: (c.olderCount ?? 0) + c.items.length - PAGE } : c));
    setOlder(COLLAPSED);
  }, [setConv]);

  const expand = useCallback(() => { setOlder((o) => ({ ...o, expanded: true })); loadOlder(); }, [loadOlder]);

  return { conv, setConv, pushDelta, load, older, loadOlder, expand, collapse };
}
