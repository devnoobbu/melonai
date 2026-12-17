// The message box with its own state: typing re-renders only this component, never the message list. The draft is
// kept in localStorage (shared by the AI Terminal tab and the floating chat), written shortly after typing stops.
import { projectKey } from '../project';
import { forwardRef, memo, ReactNode, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { ImageRef } from './client';
import { AttachButton, PendingImages, useImageAttach } from './Attachments';
import { SpellTextarea } from './SpellTextarea';
import { Icon } from './icons';

const draftKey = () => projectKey('ai.draft'); // per project, looked up each time
const readDraft = () => { try { const r = localStorage.getItem(draftKey()); return r === null ? '' : String(JSON.parse(r)); } catch { return ''; } };
const writeDraft = (t: string) => { try { localStorage.setItem(draftKey(), JSON.stringify(t)); } catch { /* storage unavailable */ } };

/** The draft, saved 300 ms after the last change (and at once when the page or the composer goes away). */
function useDraft() {
  const [draft, setDraftState] = useState(readDraft);
  const pending = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const save = useCallback(() => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (pending.current !== null) { writeDraft(pending.current); pending.current = null; }
  }, []);
  const setDraft = useCallback((t: string) => {
    setDraftState(t);
    pending.current = t;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(save, 300);
  }, [save]);
  useEffect(() => {
    addEventListener('pagehide', save);
    return () => { removeEventListener('pagehide', save); save(); };
  }, [save]);
  return [draft, setDraft] as const;
}

export interface ComposerHandle { setText(t: string): void; append(t: string): void; send(): void; focus(): void }

export const Composer = memo(forwardRef<ComposerHandle, {
  className?: string; placeholder: string; online: boolean; busy: boolean; small?: boolean;
  hint: ReactNode; extra?: ReactNode; stopTitle?: string; stopDisabled?: boolean; onStop: () => void;
  /** Sends the message; resolves true when it was accepted (the box is cleared then). */
  onSend: (text: string, images: ImageRef[]) => Promise<boolean>;
  /** Called when the box goes from empty to filled or back (for the "Send anyway" button). */
  onContent?: (has: boolean) => void;
}>(function Composer({ className = '', placeholder, online, busy, small, hint, extra, stopTitle = 'Stop', stopDisabled, onStop, onSend, onContent }, ref) {
  const [draft, setDraft] = useDraft();
  const att = useImageAttach();
  const ta = useRef<HTMLTextAreaElement>(null);
  const sending = useRef(false);
  const has = !!draft.trim() || att.refs.length > 0;
  const canSend = has && !att.uploading && online;
  useEffect(() => { onContent?.(has); }, [has, onContent]);

  const send = async () => {
    const t = draft.trim();
    if ((!t && !att.refs.length) || att.uploading || sending.current) return;
    sending.current = true;
    try { if (await onSend(t, att.refs)) { setDraft(''); att.clear(); } } finally { sending.current = false; }
  };
  const caretToEnd = () => requestAnimationFrame(() => { const el = ta.current; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } });
  useImperativeHandle(ref, () => ({
    setText: (t) => setDraft(t),
    // "Ask Claude about this document": add the reference on its own line and put the cursor after it
    append: (t) => { setDraft(draft.trim() ? `${draft.trimEnd()}\n${t}` : t); caretToEnd(); },
    send: () => { void send(); },
    focus: () => ta.current?.focus(),
  }));

  return (
    <div className={`composer ${className}`}>
      <div className={`composer-box${att.dragging ? ' drop' : ''}`} {...att.bind}>
        <PendingImages att={att} />
        <SpellTextarea ref={ta} rows={2} value={draft} placeholder={placeholder} disabled={!online} onText={setDraft}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (!busy) void send(); } }} />
        <div className="composer-foot">
          <AttachButton att={att} disabled={!online} />
          <span className="muted small">{hint}</span>
          <span className="spacer" />
          {extra}
          {busy
            ? <button className="send-btn stop" title={stopTitle} onClick={onStop} disabled={stopDisabled}><Icon name="stop" size={small ? 15 : 16} /></button>
            : <button className="send-btn" title={att.uploading ? 'Waiting for the images to upload' : 'Send (Enter)'} onClick={() => void send()} disabled={!canSend}><Icon name="send" size={small ? 17 : 18} /></button>}
        </div>
      </div>
    </div>
  );
}));
