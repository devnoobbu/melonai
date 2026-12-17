// Project knowledge in the Melon Chat: the list of the project's reference documents, with "Ask Claude" per document.
// Uploading, previews and descriptions live on the Project → Knowledge page (Knowledge.tsx); a click opens it there.
// Claude's instructions only list the documents (ai-terminal/context-docs.ts); it opens one when the user asks for it.
import { useEffect, useState } from 'react';
import type { ConnState } from './client';
import { api, KnowledgeDoc } from '../api';
import { kindClass, size } from '../Knowledge';
import { Icon } from './icons';
import { Section } from './ProjectPanel';

const openKnowledge = (id = '') => window.dispatchEvent(new CustomEvent('melon:open-knowledge', { detail: id }));

export function KnowledgeSection({ conn, onAsk }: { conn: ConnState; onAsk: (text: string) => void }) {
  const [docs, setDocs] = useState<KnowledgeDoc[] | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { api.knowledge().then((r) => setDocs(r.docs)).catch((e) => setMsg((e as Error).message)); }, [conn]);

  return (
    <Section id="knowledge" title={`Project knowledge${docs?.length ? ` (${docs.length})` : ''}`}
      right={<button className="icon ghost" title="Add or manage documents (Project → Knowledge)" onClick={() => openKnowledge()}><Icon name="plus" size={14} /></button>}>
      <p className="muted small">Claude only opens these when you ask it to refer to one (e.g. "check this against the BRD").</p>
      {msg && <p className="small fail-text wrap">{msg}</p>}
      {docs?.map((d) => (
        <div key={d.id} className="kn-row">
          <button className="kn-main" onClick={() => openKnowledge(d.id)} title="Preview in Project → Knowledge">
            <span className={`kn-ico ${kindClass(d.ext)}`}>{d.ext.toUpperCase().slice(0, 4)}</span>
            <span className="recent-name"><b>{d.name}</b><span className="muted small">{d.description || `${size(d.size)} · ${new Date(d.uploadedAt).toLocaleDateString()}`}</span></span>
          </button>
          <button className="icon ghost" title="Ask Claude about this document" onClick={() => onAsk(`Refer to the project document "${d.name}": `)}><Icon name="chat" size={14} /></button>
        </div>
      ))}
      {docs && !docs.length && <p className="muted small">No documents yet. <a href="#" onClick={(e) => { e.preventDefault(); openKnowledge(); }}>Add them in Project → Knowledge</a>.</p>}
    </Section>
  );
}
