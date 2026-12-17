import { FormEvent, useEffect, useRef, useState } from 'react';

// The one in-app dialog for every confirmation and question: never window.confirm / alert / prompt.
// confirmDialog() and promptDialog() return a promise; <DialogHost /> (mounted once in main.tsx) shows them one at a
// time in a native <dialog>, which gives the backdrop, the top layer (above every other modal), focus trapping and Esc.

interface Ask {
  title: string;
  /** Longer text under the title; blank lines split paragraphs. */
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** A destructive action: red button, and Cancel (not the action) has the focus, so Enter does not delete. */
  danger?: boolean;
  /** Asks for text. mustMatch: the confirm button stays off until exactly this is typed (e.g. a project name). */
  input?: { label: string; placeholder?: string; mustMatch?: string };
}
type Pending = Ask & { resolve: (value: string | null) => void };

let enqueue: ((p: Pending) => void) | null = null;
// No host mounted: treat it as cancelled rather than doing a destructive action unasked.
const ask = (a: Ask) => new Promise<string | null>((resolve) => (enqueue ? enqueue({ ...a, resolve }) : resolve(null)));

/** true when the user confirms. */
export const confirmDialog = (a: Omit<Ask, 'input'>) => ask(a).then((v) => v !== null);
/** The typed text, or null when cancelled. */
export const promptDialog = (a: Ask & { input: NonNullable<Ask['input']> }) => ask(a);

export function DialogHost() {
  const [queue, setQueue] = useState<Pending[]>([]);
  const [value, setValue] = useState('');
  const ref = useRef<HTMLDialogElement>(null);
  const pressedOn = useRef<EventTarget | null>(null);
  const cur = queue[0];

  useEffect(() => { enqueue = (p) => setQueue((q) => [...q, p]); return () => { enqueue = null; }; }, []);
  useEffect(() => {
    const d = ref.current;
    if (!cur || !d) return;
    setValue('');
    if (!d.open) d.showModal();
    d.querySelector<HTMLElement>('[data-focus]')?.focus();
  }, [cur]);

  const done = (v: string | null) => {
    if (!cur) return;
    if (queue.length === 1) ref.current?.close();
    cur.resolve(v);
    setQueue((q) => q.slice(1));
  };
  const blocked = !!cur?.input?.mustMatch && value.trim() !== cur.input.mustMatch;
  const submit = (e: FormEvent) => { e.preventDefault(); if (!blocked) done(cur?.input ? value : ''); };

  return (
    <dialog
      ref={ref}
      className="ask"
      aria-labelledby="ask-title"
      onCancel={(e) => { e.preventDefault(); done(null); }}
      onMouseDown={(e) => { pressedOn.current = e.target; }}
      // A click on the backdrop lands on the <dialog> itself; only cancel when the press also began there (not a text drag).
      onClick={(e) => { if (e.target === ref.current && pressedOn.current === ref.current) done(null); }}
    >
      {cur && (
        <form onSubmit={submit}>
          <h2 id="ask-title">{cur.title}</h2>
          {cur.message && <p className="ask-message">{cur.message}</p>}
          {cur.input && (
            <label className="field">
              <div className="field-label">{cur.input.label}</div>
              <input data-focus value={value} onChange={(e) => setValue(e.target.value)} placeholder={cur.input.placeholder} />
            </label>
          )}
          <div className="ask-actions">
            <button type="button" className="btn" onClick={() => done(null)} data-focus={cur.danger && !cur.input ? '' : undefined}>{cur.cancelLabel ?? 'Cancel'}</button>
            <button type="submit" className={'btn ' + (cur.danger ? 'danger' : 'primary')} disabled={blocked} data-focus={!cur.danger && !cur.input ? '' : undefined}>{cur.confirmLabel ?? 'OK'}</button>
          </div>
        </form>
      )}
    </dialog>
  );
}
