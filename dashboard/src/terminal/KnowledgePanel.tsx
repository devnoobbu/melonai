// Project knowledge: reference documents (approved BRD, specs, screenshots...) Claude can refer to when asked, like the
// knowledge of a Claude project. They are only listed in Claude's instructions; it opens one when the user asks for it.
import { DragEvent, useEffect, useRef, useState } from 'react';
import { ai, ConnState, ContextDoc } from './client';
import { CodeBlock, Markdown } from './markdown';
import { Icon } from './icons';
import { Section } from './ProjectPanel';

const ACCEPT = '.pdf,.docx,.xlsx,.xls,.pptx,.csv,.md,.txt,.json,.png,.jpg,.jpeg,.gif,.webp';
const IMAGE = ['png', 'jpg', 'jpeg', 'gif', 'webp'];

const size = (b: number) => (b < 1024 ? `${b} B` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`);
const kind = (ext: string) => (ext === 'pdf' ? 'k-pdf' : ['docx', 'md', 'txt'].includes(ext) ? 'k-doc' : ['xlsx', 'xls', 'csv', 'json'].includes(ext) ? 'k-sheet' : IMAGE.includes(ext) ? 'k-img' : 'k-deck');

export function KnowledgeSection({ conn, onAsk }: { conn: ConnState; onAsk: (text: string) => void }) {
  const [docs, setDocs] = useState<ContextDoc[] | null>(null);
  const [uploading, setUploading] = useState<string[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);
  const [open, setOpen] = useState<ContextDoc | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const load = () => ai.docs().then((r) => setDocs(r.docs)).catch((e) => setMsg(e.message));
  useEffect(() => { if (conn === 'online') load(); }, [conn]);

  const upload = async (files: File[]) => {
    if (!files.length) return;
    setMsg(null);
    setUploading(files.map((f) => f.name));
    const errors: string[] = [];
    for (const f of files) {
      try { await ai.uploadDoc(f); } catch (e) { errors.push(`${f.name}: ${(e as Error).message}`); }
      setUploading((u) => u.filter((n) => n !== f.name));
    }
    if (errors.length) setMsg(errors.join('\n'));
    load();
  };
  const onDrop = (e: DragEvent) => { e.preventDefault(); setDrag(false); upload([...e.dataTransfer.files]); };
  const remove = async (d: ContextDoc) => {
    if (!window.confirm(`Remove "${d.name}" from the project knowledge?\n\nThe uploaded copy is deleted; your original file is not touched.`)) return;
    try { await ai.removeDoc(d.id); setOpen(null); load(); } catch (e) { setMsg((e as Error).message); }
  };

  return (
    <Section id="knowledge" title={`Project knowledge${docs?.length ? ` (${docs.length})` : ''}`}
      right={<button className="icon ghost" title="Add documents" disabled={conn !== 'online'} onClick={() => input.current?.click()}><Icon name="plus" size={14} /></button>}>
      <input ref={input} type="file" multiple accept={ACCEPT} hidden onChange={(e) => { upload([...(e.target.files ?? [])]); e.target.value = ''; }} />
      <div className={`kn-drop${drag ? ' over' : ''}`} onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={onDrop}
        onClick={() => conn === 'online' && input.current?.click()} role="button" tabIndex={0}>
        <Icon name="upload" size={18} />
        <span><b>Drop files or click to upload</b><span className="muted small">PDF, Word, Excel, PowerPoint, CSV, Markdown, text, images</span></span>
      </div>
      <p className="muted small">Claude only opens these when you ask it to refer to one (e.g. "check this against the BRD").</p>
      {uploading.map((n) => <div key={n} className="kn-row busy"><span className="spinner" /><span className="recent-name"><b>{n}</b><span className="muted small">Uploading…</span></span></div>)}
      {msg && <p className="small fail-text wrap">{msg}</p>}
      {docs?.map((d) => (
        <div key={d.id} className="kn-row">
          <button className="kn-main" onClick={() => setOpen(d)} title={d.description || d.name}>
            <span className={`kn-ico ${kind(d.ext)}`}>{d.ext.toUpperCase().slice(0, 4)}</span>
            <span className="recent-name"><b>{d.name}</b><span className="muted small">{d.description || `${size(d.size)} · ${new Date(d.uploadedAt).toLocaleDateString()}`}</span></span>
          </button>
          <button className="icon ghost" title="Ask Claude about this document" onClick={() => onAsk(`Refer to the project document "${d.name}": `)}><Icon name="chat" size={14} /></button>
        </div>
      ))}
      {docs && !docs.length && !uploading.length && <p className="muted small">No documents yet.</p>}
      {open && <DocDrawer doc={open} onClose={() => setOpen(null)} onRemove={() => remove(open)} onSaved={(d) => { setOpen(d); load(); }}
        onAsk={() => { onAsk(`Refer to the project document "${open.name}": `); setOpen(null); }} />}
    </Section>
  );
}

function DocDrawer({ doc, onClose, onRemove, onSaved, onAsk }: { doc: ContextDoc; onClose: () => void; onRemove: () => void; onSaved: (d: ContextDoc) => void; onAsk: () => void }) {
  const [desc, setDesc] = useState(doc.description);
  const [url, setUrl] = useState<string | null>(null);
  const [text, setText] = useState<{ content: string | null; note?: string | null; truncated?: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const visual = doc.ext === 'pdf' || IMAGE.includes(doc.ext);

  useEffect(() => {
    let made: string | null = null;
    if (visual) ai.docBlob(doc.id).then((b) => { made = URL.createObjectURL(b); setUrl(made); }).catch((e) => setErr(e.message));
    else ai.docText(doc.id).then(setText).catch((e) => setErr(e.message));
    return () => { if (made) URL.revokeObjectURL(made); };
  }, [doc.id, visual]);

  const openOriginal = async () => {
    try { const u = URL.createObjectURL(await ai.docBlob(doc.id)); window.open(u, '_blank'); setTimeout(() => URL.revokeObjectURL(u), 60_000); }
    catch (e) { setErr((e as Error).message); }
  };
  const save = async () => { try { onSaved(await ai.patchDoc(doc.id, { description: desc })); } catch (e) { setErr((e as Error).message); } };

  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer wide kn-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h3>{doc.name}</h3><button className="icon" onClick={onClose}>✕</button></div>
        <p className="muted small">{size(doc.size)} · uploaded {new Date(doc.uploadedAt).toLocaleString()} · <span className="mono">{doc.text ?? doc.file}</span></p>
        <label className="small"><b>What is this document?</b> <span className="muted">(Claude sees this line, so it knows when the document is relevant)</span></label>
        <textarea rows={2} value={desc} maxLength={500} placeholder="e.g. Approved BRD v2.1, signed 2026-09-30 — business rules for orders and payments" onChange={(e) => setDesc(e.target.value)} />
        <div className="kn-actions">
          <button className="btn primary" disabled={desc.trim() === doc.description} onClick={save}>Save description</button>
          <button className="btn" onClick={onAsk}>Ask Claude about it</button>
          <button className="btn" onClick={openOriginal}>Open original</button>
          <button className="btn danger" onClick={onRemove}><Icon name="trash" size={14} /> Remove</button>
        </div>
        {err && <div className="error-bar">{err}</div>}
        {doc.textError && <p className="small fail-text">{doc.textError} Claude cannot read this file; convert it to PDF and upload it again.</p>}
        <div className="kn-preview">
          {doc.ext === 'pdf' && url && <iframe title={doc.name} src={url} />}
          {IMAGE.includes(doc.ext) && url && <img alt={doc.name} src={url} />}
          {text && (text.content == null ? <p className="muted">{text.note ?? 'No preview available.'}</p>
            : doc.ext === 'md' ? <Markdown text={text.content} />
              : <CodeBlock code={text.content} lang={doc.text ? 'md' : doc.ext} />)}
          {text?.truncated && <p className="muted small">Preview shortened; Claude reads the whole file.</p>}
        </div>
      </aside>
    </div>
  );
}
