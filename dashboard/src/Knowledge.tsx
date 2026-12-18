import { DragEvent, useEffect, useMemo, useRef, useState } from 'react';
import { api, KnowledgeDoc, KnowledgePreview } from './api';
import { withProject } from './project';
import { usePersisted } from './usePersisted';
import { Markdown } from './terminal/markdown';
import { confirmDialog } from './Dialog';

/**
 * Project → Knowledge: the project's reference documents (approved BRD, specs, screenshots, the export templates).
 * The Melon Chat lists the same files for Claude, who opens one when asked. Served by the QA API (server/knowledge.ts),
 * so this page works without the Melon Chat running.
 */
export const ACCEPT = '.pdf,.docx,.xlsx,.xls,.pptx,.csv,.md,.txt,.json,.png,.jpg,.jpeg,.gif,.webp';
const IMAGE = ['png', 'jpg', 'jpeg', 'gif', 'webp'];
export const size = (b: number) => (b < 1024 ? `${b} B` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`);
export const kindClass = (ext: string) => (ext === 'pdf' ? 'k-pdf' : ['docx', 'md', 'txt'].includes(ext) ? 'k-doc' : ['xlsx', 'xls', 'csv', 'json'].includes(ext) ? 'k-sheet' : IMAGE.includes(ext) ? 'k-img' : 'k-deck');
const rawUrl = (id: string, download = false) => withProject(`/api/knowledge/${id}/raw${download ? '?download=1' : ''}`);

export default function KnowledgePage() {
  const [docs, setDocs] = useState<KnowledgeDoc[] | null>(null);
  const [selected, setSelected] = usePersisted<string>('knowledge.selected', '');
  const [q, setQ] = useState('');
  const [uploading, setUploading] = useState<string[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const load = () => api.knowledge().then((r) => setDocs(r.docs)).catch((e) => setMsg((e as Error).message));
  useEffect(() => { load(); }, []);

  const upload = async (files: File[]) => {
    if (!files.length) return;
    setMsg(null);
    setUploading(files.map((f) => f.name));
    const errors: string[] = [];
    let last = '';
    for (const f of files) {
      try { last = (await api.uploadKnowledge(f)).id; } catch (e) { errors.push(`${f.name}: ${(e as Error).message}`); }
      setUploading((u) => u.filter((n) => n !== f.name));
    }
    if (errors.length) setMsg(errors.join('\n'));
    await load();
    if (last) setSelected(last);
  };
  const onDrop = (e: DragEvent) => { e.preventDefault(); setDrag(false); upload([...e.dataTransfer.files]); };

  const shown = useMemo(() => {
    const n = q.trim().toLowerCase();
    return (docs ?? []).filter((d) => !n || `${d.name} ${d.description} ${d.usedFor.join(' ')}`.toLowerCase().includes(n))
      .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  }, [docs, q]);
  const doc = docs?.find((d) => d.id === selected) ?? null;

  return (
    <div className="knowledge" onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={(e) => { if (e.currentTarget === e.target) setDrag(false); }} onDrop={onDrop}>
      <div className="kn-list">
        <input ref={input} type="file" multiple accept={ACCEPT} hidden onChange={(e) => { upload([...(e.target.files ?? [])]); e.target.value = ''; }} />
        <div className={`kn-drop${drag ? ' over' : ''}`} onClick={() => input.current?.click()} role="button" tabIndex={0}
          onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && input.current?.click()}>
          <span aria-hidden>⬆</span>
          <span><b>Drop files or click to upload</b><span className="muted small">PDF, Word, Excel, PowerPoint, CSV, Markdown, text, images · up to 50 MB</span></span>
        </div>
        {(docs?.length ?? 0) > 5 && <input className="kn-search" placeholder="Search documents…" value={q} onChange={(e) => setQ(e.target.value)} />}
        {msg && <p className="small fail-text wrap">{msg}</p>}
        {uploading.map((n) => <div key={n} className="kn-item busy"><span className="spinner" /> <b>{n}</b> <span className="muted small">Uploading…</span></div>)}
        {shown.map((d) => (
          <button key={d.id} className={'kn-item' + (d.id === selected ? ' on' : '')} onClick={() => setSelected(d.id)} title={d.description || d.name}>
            <span className={`kn-ico ${kindClass(d.ext)}`}>{d.ext.toUpperCase().slice(0, 4)}</span>
            <span className="kn-item-text">
              <b>{d.name}</b>
              <span className="muted small">{d.description || `${size(d.size)} · ${new Date(d.uploadedAt).toLocaleDateString()}`}</span>
              {d.usedFor.length > 0 && <span className="kn-used">{d.usedFor.map((u) => <span key={u} className="badge">📋 {u}</span>)}</span>}
            </span>
          </button>
        ))}
        {docs && !docs.length && !uploading.length && <p className="muted small">No documents yet. Add the approved BRD, the specs, and the templates the exports fill (RTM, Test Report, Test Data, Defect Tracker).</p>}
        {docs && docs.length > 0 && !shown.length && <p className="muted small">No document matches.</p>}
        <p className="muted small kn-foot">Melon Chat sees this list and opens a document only when you ask it to (e.g. "check this against the BRD").</p>
      </div>
      <div className="kn-view">
        {doc ? <DocView key={doc.id} doc={doc} onChanged={load} onRemoved={() => { setSelected(''); load(); }} />
          : <p className="muted kn-empty">{docs?.length ? 'Pick a document to preview it.' : ''}</p>}
      </div>
    </div>
  );
}

function DocView({ doc, onChanged, onRemoved }: { doc: KnowledgeDoc; onChanged: () => void; onRemoved: () => void }) {
  const [preview, setPreview] = useState<KnowledgePreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [desc, setDesc] = useState(doc.description);
  const [sheet, setSheet] = useState(0);
  useEffect(() => { api.knowledgePreview(doc.id).then(setPreview).catch((e) => setErr((e as Error).message)); }, [doc.id]);
  useEffect(() => setDesc(doc.description), [doc.description]);

  const save = async () => { try { await api.patchKnowledge(doc.id, desc); onChanged(); } catch (e) { setErr((e as Error).message); } };
  const remove = async () => {
    if (!(await confirmDialog({ title: `Remove "${doc.name}" from the project knowledge?`, message: 'The uploaded copy is deleted; your original file is not touched.', confirmLabel: 'Remove', danger: true }))) return;
    try { await api.removeKnowledge(doc.id); onRemoved(); } catch (e) { setErr((e as Error).message); }
  };

  return (
    <div className="kn-doc">
      <div className="kn-doc-head">
        <div>
          <h3>{doc.name}</h3>
          <p className="muted small">{size(doc.size)} · uploaded {new Date(doc.uploadedAt).toLocaleString()}{doc.usedFor.length ? ` · used by the ${doc.usedFor.join(', ')} export` : ''}</p>
        </div>
        <div className="kn-actions">
          <a className="btn" href={rawUrl(doc.id)} target="_blank" rel="noreferrer">Open ↗</a>
          <a className="btn" href={rawUrl(doc.id, true)} download={doc.name}>⬇ Download</a>
          <button className="btn danger" onClick={remove}>🗑 Remove</button>
        </div>
      </div>
      <div className="kn-desc">
        <input value={desc} maxLength={500} onChange={(e) => setDesc(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && desc.trim() !== doc.description && save()}
          placeholder="What is this document? e.g. Approved BRD v2.1, signed 2026-09-30 (Claude sees this line)" aria-label="Description" />
        <button className="btn small-btn primary" disabled={desc.trim() === doc.description} onClick={save}>Save</button>
      </div>
      {err && <div className="error-bar">{err}</div>}
      {doc.textError && <p className="small fail-text">{doc.textError} Claude cannot read this file; convert it to PDF and upload it again.</p>}
      <div className="kn-preview-pane">
        {!preview && !err && <p className="muted">Loading preview…</p>}
        {preview?.kind === 'native' && (doc.ext === 'pdf'
          ? <iframe title={doc.name} src={rawUrl(doc.id)} />
          : <img alt={doc.name} src={rawUrl(doc.id)} />)}
        {preview?.kind === 'sheets' && <Sheets sheets={preview.sheets} active={Math.min(sheet, preview.sheets.length - 1)} onPick={setSheet} />}
        {(preview?.kind === 'markdown' || preview?.kind === 'text') && <>
          {preview.note && <p className="muted small">{preview.note}</p>}
          {preview.kind === 'markdown' ? <div className="md kn-text"><Markdown text={preview.content} /></div> : <pre className="kn-text kn-plain">{preview.content}</pre>}
          {preview.truncated && <p className="muted small">Preview shortened: download the file for the rest.</p>}
        </>}
        {preview?.kind === 'none' && <p className="muted">{preview.note}</p>}
      </div>
    </div>
  );
}

function Sheets({ sheets, active, onPick }: { sheets: { name: string; rows: string[][]; more: number }[]; active: number; onPick: (i: number) => void }) {
  const s = sheets[active];
  if (!s) return <p className="muted">The workbook is empty.</p>;
  const width = Math.max(0, ...s.rows.map((r) => r.length));
  return (
    <>
      {sheets.length > 1 && (
        <div className="subtabs kn-sheets" role="tablist">
          {sheets.map((x, i) => <button key={x.name} role="tab" aria-selected={i === active} className={'chip' + (i === active ? ' on' : '')} onClick={() => onPick(i)}>{x.name}</button>)}
        </div>
      )}
      {!s.rows.length ? <p className="muted">This sheet is empty.</p> : (
        <div className="table-wrap kn-table">
          <table>
            <tbody>
              {s.rows.map((r, i) => (
                <tr key={i}><td className="kn-rownum">{i + 1}</td>{Array.from({ length: width }, (_, j) => <td key={j}>{r[j] ?? ''}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {s.more > 0 && <p className="muted small">Showing the first {s.rows.length} rows; {s.more} more in the file (Download).</p>}
    </>
  );
}
