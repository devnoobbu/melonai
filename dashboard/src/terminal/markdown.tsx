import { memo, ReactNode, useState } from 'react';
import { ai } from './client';

// A small Markdown renderer for Claude's answers (no extra dependency): headings, lists, tables, quotes, fenced code
// with highlighting and copy, inline code, bold/italic and links. React escapes all text, so nothing is injected as HTML.

export async function copyText(text: string) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button className="btn small-btn" onClick={async () => { if (await copyText(text)) { setDone(true); setTimeout(() => setDone(false), 1400); } }}>
      {done ? 'Copied' : label}
    </button>
  );
}

// ---- syntax highlighting (keywords, strings, comments, numbers) ----

const KW: Record<string, string> = {
  js: 'const let var function return if else for while do switch case break continue new class extends import from export default async await try catch finally throw typeof instanceof in of this super null undefined true false void yield static get set',
  ts: 'interface type enum implements private public protected readonly declare namespace as satisfies keyof unknown never any string number boolean',
  py: 'def class return if elif else for while in not and or import from as try except finally raise with lambda None True False self pass break continue yield async await global',
  sh: 'if then else elif fi for in do done while case esac function export local return echo cd set unset',
  ps: 'function param if else elseif foreach for while return try catch finally throw switch begin process end',
  sql: 'select from where insert into values update set delete create table index drop alter join left right inner outer on group by order having limit as and or not null primary key',
  css: '',
};
const LANG: Record<string, string> = { javascript: 'js', jsx: 'js', mjs: 'js', cjs: 'js', typescript: 'ts', tsx: 'ts', python: 'py', bash: 'sh', shell: 'sh', zsh: 'sh', console: 'sh', powershell: 'ps', ps1: 'ps', pwsh: 'ps' };

function highlight(code: string, langRaw: string): ReactNode {
  const lang = LANG[langRaw] ?? langRaw;
  if (lang === 'diff') {
    return code.split('\n').map((l, i) => <span key={i} className={l.startsWith('+') ? 'tok-add' : l.startsWith('-') ? 'tok-del' : l.startsWith('@@') ? 'tok-c' : undefined}>{l}{'\n'}</span>);
  }
  const kw = `${KW[lang] ?? ''} ${lang === 'ts' ? KW.js : ''}`.trim();
  const words = new Set(kw ? kw.split(/\s+/) : []);
  if (!words.size && !['json', 'css', 'html', 'xml', 'yaml', 'yml'].includes(lang)) return code;
  const hashComment = ['py', 'sh', 'ps', 'yaml', 'yml'].includes(lang);
  const re = new RegExp([
    hashComment ? '(#[^\\n]*)' : '(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/|<!--[\\s\\S]*?-->)',
    '("(?:[^"\\\\\\n]|\\\\.)*"|\'(?:[^\'\\\\\\n]|\\\\.)*\'|`(?:[^`\\\\]|\\\\.)*`)',
    '(\\b\\d+(?:\\.\\d+)?\\b)',
    '([A-Za-z_$][\\w$-]*)',
  ].join('|'), 'g');
  const out: ReactNode[] = [];
  let last = 0, m: RegExpExecArray | null, k = 0;
  while ((m = re.exec(code))) {
    if (m.index > last) out.push(code.slice(last, m.index));
    if (m[1]) out.push(<span key={k++} className="tok-c">{m[1]}</span>);
    else if (m[2]) out.push(<span key={k++} className="tok-s">{m[2]}</span>);
    else if (m[3]) out.push(<span key={k++} className="tok-n">{m[3]}</span>);
    else if (m[4] && words.has(lang === 'sql' ? m[4].toLowerCase() : m[4])) out.push(<span key={k++} className="tok-k">{m[4]}</span>);
    else out.push(m[0]);
    last = re.lastIndex;
  }
  if (last < code.length) out.push(code.slice(last));
  return out;
}

export function CodeBlock({ code, lang = '', maxHeight }: { code: string; lang?: string; maxHeight?: number }) {
  return (
    <div className="code-block">
      <div className="code-head"><span>{lang || 'text'}</span><CopyButton text={code} /></div>
      <pre style={maxHeight ? { maxHeight } : undefined}><code>{highlight(code, lang.toLowerCase())}</code></pre>
    </div>
  );
}

// ---- local file paths (screenshots, PDFs, logs) open in a new tab ----

const OPEN_EXT = 'png|jpe?g|gif|webp|bmp|pdf|txt|log|md|csv|json';
// A whole inline-code span that is a path: absolute (C:\..., D:/...) or project-relative with a folder (test-results/x.png).
const CODE_PATH = new RegExp(`^(?:[A-Za-z]:[\\\\/]|\\.{0,2}[\\\\/]?[\\w.-]+[\\\\/])[^\\n\`<>"|*?]*\\.(?:${OPEN_EXT})$`, 'i');
const fileUrlToPath = (href: string) => decodeURIComponent(href.replace(/^file:\/\/\/?/i, ''));
const isLocalHref = (href: string) => /^(?:file:\/\/|[A-Za-z]:[\\/])/i.test(href);

/** Fetches the file through the AI Terminal service (the token travels in a header) and shows it in a new tab. */
async function openLocalFile(path: string) {
  const w = window.open('', '_blank'); // opened now, inside the click, so the popup blocker allows it
  if (w) w.document.title = path.split(/[\\/]/).pop() ?? path;
  try {
    const url = URL.createObjectURL(await ai.localFileBlob(path));
    if (w) w.location.href = url; else window.open(url, '_blank');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (e) {
    if (w) { w.document.body.style.font = '14px system-ui, sans-serif'; w.document.body.textContent = `Could not open ${path}: ${(e as Error).message}`; }
  }
}

function FileLink({ path, children }: { path: string; children: ReactNode }) {
  return <a href="#" className="file-link" title={`Open ${path} in a new tab`} onClick={(e) => { e.preventDefault(); void openLocalFile(path); }}>{children}</a>;
}

// ---- inline ----

function inline(text: string, keyBase = ''): ReactNode[] {
  const out: ReactNode[] = [];
  const re = new RegExp(
    /(`[^`\n]+`)|(\*\*[^*\n]+\*\*|__[^_\n]+__)|(\*[^*\n]+\*|(?<![\w])_[^_\n]+_(?![\w]))|(\[[^\]\n]+\]\((?:https?:\/\/|file:\/\/|\/|[A-Za-z]:[\\/])[^)\s]+\))|(https?:\/\/[^\s)<>]+)/.source
    + `|((?<![\\w/\\\\])[A-Za-z]:[\\\\/][^\\s\`'"<>|*?()]*?\\.(?:${OPEN_EXT})(?![\\w]))`, 'gi');
  let last = 0, m: RegExpExecArray | null, k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = `${keyBase}-${k++}`;
    if (m[1]) {
      const code = m[1].slice(1, -1);
      out.push(CODE_PATH.test(code.trim()) ? <FileLink key={key} path={code.trim()}><code className="inline-code">{code}</code></FileLink> : <code key={key} className="inline-code">{code}</code>);
    }
    else if (m[2]) out.push(<strong key={key}>{inline(m[2].slice(2, -2), key)}</strong>);
    else if (m[3]) out.push(<em key={key}>{inline(m[3].slice(1, -1), key)}</em>);
    else if (m[4]) {
      const mm = m[4].match(/^\[([^\]]+)\]\(([^)]+)\)$/)!;
      out.push(isLocalHref(mm[2]) ? <FileLink key={key} path={fileUrlToPath(mm[2])}>{mm[1]}</FileLink> : <a key={key} href={mm[2]} target="_blank" rel="noreferrer">{mm[1]}</a>);
    }
    else if (m[5]) out.push(<a key={key} href={m[5]} target="_blank" rel="noreferrer">{m[5]}</a>);
    else if (m[6]) out.push(<FileLink key={key} path={m[6]}>{m[6]}</FileLink>);
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

// ---- blocks ----

// Memoized: a message is only parsed again when its own text changes (not when the chat around it re-renders).
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0, k = 0;
  const isTableSep = (l: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
  const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*(```+|~~~+)\s*([\w+#.-]*)/);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i++; // closing fence (missing while streaming: the block simply ends with the text)
      blocks.push(<CodeBlock key={k++} code={body.join('\n')} lang={fence[2]} />);
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { const n = Math.min(6, h[1].length + 2); const Tag = `h${n}` as 'h3'; blocks.push(<Tag key={k++} className="md-h">{inline(h[2])}</Tag>); i++; continue; }
    if (/^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/.test(line)) { blocks.push(<hr key={k++} />); i++; continue; }
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      blocks.push(
        <div key={k++} className="md-table"><table>
          <thead><tr>{head.map((c, j) => <th key={j}>{inline(c)}</th>)}</tr></thead>
          <tbody>{rows.map((r, ri) => <tr key={ri}>{r.map((c, j) => <td key={j}>{inline(c)}</td>)}</tr>)}</tbody>
        </table></div>,
      );
      continue;
    }
    if (/^\s*>/.test(line)) {
      const q: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
      blocks.push(<blockquote key={k++}><Markdown text={q.join('\n')} /></blockquote>);
      continue;
    }
    const li = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (li) {
      const ordered = /\d/.test(li[2]);
      const items: { text: string; sub: string[] }[] = [];
      const indent = li[1].length;
      while (i < lines.length) {
        const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
        if (m && m[1].length <= indent) { items.push({ text: m[3], sub: [] }); i++; continue; }
        if (lines[i].trim() && (/^\s+/.test(lines[i]) || m) && items.length) { items[items.length - 1].sub.push(lines[i].slice(Math.min(indent + 2, lines[i].search(/\S/)))); i++; continue; }
        break;
      }
      const List = ordered ? 'ol' : 'ul';
      blocks.push(<List key={k++}>{items.map((it, j) => (
        <li key={j}>{/^\[[ xX]\]\s/.test(it.text) ? <><input type="checkbox" readOnly checked={/^\[[xX]\]/.test(it.text)} /> {inline(it.text.slice(4))}</> : inline(it.text)}
          {it.sub.length > 0 && <Markdown text={it.sub.join('\n')} />}</li>))}</List>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^\s*(```|~~~|#{1,6}\s|>|([-*+]|\d+[.)])\s)/.test(lines[i])) {
      if (lines[i].includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) break;
      para.push(lines[i++]);
    }
    if (!para.length) para.push(lines[i++]);
    blocks.push(<p key={k++}>{para.map((p, j) => <span key={j}>{j > 0 && <br />}{inline(p, String(j))}</span>)}</p>);
  }
  return <div className="md">{blocks}</div>;
});
