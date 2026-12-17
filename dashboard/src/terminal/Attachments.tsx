// Images in chat messages: paste (Ctrl+V), drop or pick them in the composer; they upload to the AI Terminal service at
// once and go with the next message. Sent messages show them as thumbnails; a click opens the full image.
import { ClipboardEvent, DragEvent, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ai, ImageRef } from './client';
import { Icon } from './icons';

const MAX_IMAGES = 10;
const MAX_BYTES = 10 * 1024 * 1024;
const ACCEPT = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

// Object URLs of images already in this browser (the composer's previews, then loaded thumbnails): fetched once per id.
const urls = new Map<string, string>();

interface Pending { key: string; name: string; url: string; ref?: ImageRef; error?: string }

let seq = 0;
const hasFiles = (e: DragEvent) => [...e.dataTransfer.types].includes('Files');

export function useImageAttach() {
  const [items, setItems] = useState<Pending[]>([]);
  const [dragging, setDragging] = useState(false);
  const count = useRef(0);
  count.current = items.length;

  const add = (files: File[]) => {
    const imgs = files.filter((f) => f.type.startsWith('image/'));
    for (const f of imgs.slice(0, Math.max(0, MAX_IMAGES - count.current))) {
      const key = `p${++seq}`;
      const name = f.name && f.name !== 'image.png' ? f.name : `pasted-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.${f.type.split('/')[1] || 'png'}`;
      const url = URL.createObjectURL(f);
      const bad = !ACCEPT.includes(f.type) ? 'Only PNG, JPEG, GIF and WebP' : f.size > MAX_BYTES ? 'Larger than 10 MB' : null;
      setItems((l) => [...l, { key, name, url, error: bad ?? undefined }]);
      count.current++;
      if (bad) continue;
      ai.uploadImage(f, name)
        .then((ref) => { urls.set(ref.id, url); setItems((l) => l.map((p) => (p.key === key ? { ...p, ref: { ...ref, name } } : p))); })
        .catch((e) => setItems((l) => l.map((p) => (p.key === key ? { ...p, error: (e as Error).message } : p))));
    }
  };
  const remove = (key: string) => setItems((l) => {
    const p = l.find((x) => x.key === key);
    if (p && !p.ref) URL.revokeObjectURL(p.url);
    return l.filter((x) => x.key !== key);
  });
  const clear = () => setItems((l) => { for (const p of l) if (!p.ref) URL.revokeObjectURL(p.url); return []; });

  const uploading = items.some((p) => !p.ref && !p.error);
  const refs = items.filter((p) => p.ref).map((p) => p.ref!);

  const bind = {
    onPaste: (e: ClipboardEvent) => {
      const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
      if (!files.length) return;
      // A copied screenshot is only an image; text copied from a document may carry a picture of itself too: keep the text then.
      if (!e.clipboardData.getData('text/plain')) e.preventDefault();
      add(files);
    },
    onDragOver: (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setDragging(true); },
    onDragLeave: (e: DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); },
    onDrop: (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); setDragging(false); add([...e.dataTransfer.files]); },
  };
  return { items, refs, uploading, dragging, add, remove, clear, bind };
}

export type ImageAttach = ReturnType<typeof useImageAttach>;

/** The images waiting in the composer, above the text box. */
export function PendingImages({ att }: { att: ImageAttach }) {
  if (!att.items.length) return null;
  return (
    <div className="att-row">
      {att.items.map((p) => (
        <div key={p.key} className={`att-thumb${p.error ? ' err' : ''}`} title={p.error ? `${p.name}: ${p.error}` : p.name}>
          <img src={p.url} alt={p.name} />
          {!p.ref && !p.error && <span className="att-busy"><span className="spinner" /></span>}
          {p.error && <span className="att-err">!</span>}
          <button className="att-x" title="Remove" aria-label={`Remove ${p.name}`} onClick={() => att.remove(p.key)}><Icon name="x" size={11} /></button>
        </div>
      ))}
    </div>
  );
}

/** "Attach image" button with its hidden file picker. */
export function AttachButton({ att, disabled }: { att: ImageAttach; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button className="icon ghost att-btn" title="Attach images (or paste with Ctrl+V / drop them here)" aria-label="Attach images" disabled={disabled} onClick={() => input.current?.click()}><Icon name="image" size={17} /></button>
      <input ref={input} type="file" accept={ACCEPT.join(',')} multiple hidden onChange={(e) => { att.add([...(e.target.files ?? [])]); e.target.value = ''; }} />
    </>
  );
}

/** Thumbnails in a sent message. */
export function MessageImages({ images }: { images: ImageRef[] }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="att-row msg">
      {images.map((im) => <Thumb key={im.id} im={im} onOpen={setOpen} />)}
      {open && <Lightbox url={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function Thumb({ im, onOpen }: { im: ImageRef; onOpen: (url: string) => void }) {
  const [url, setUrl] = useState(urls.get(im.id) ?? null);
  const [err, setErr] = useState(false);
  useEffect(() => {
    if (url) return;
    let live = true;
    ai.imageBlob(im.id).then((b) => { const u = URL.createObjectURL(b); urls.set(im.id, u); if (live) setUrl(u); }).catch(() => live && setErr(true));
    return () => { live = false; };
  }, [im.id, url]);
  return (
    <button className="att-thumb" title={err ? `${im.name} (no longer available)` : `${im.name} — click to enlarge`} disabled={!url} onClick={() => url && onOpen(url)}>
      {url ? <img src={url} alt={im.name} /> : err ? <Icon name="image" size={20} /> : <span className="spinner" />}
    </button>
  );
}

function Lightbox({ url, onClose }: { url: string; onClose: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    addEventListener('keydown', k, true);
    return () => removeEventListener('keydown', k, true);
  }, [onClose]);
  return createPortal(<div className="att-lightbox" onClick={onClose}><img src={url} alt="" /></div>, document.body);
}
