// Small inline stroke icons (Lucide-style) for the AI Terminal, so it needs no icon dependency. They use currentColor.
import { ReactNode } from 'react';

const P: Record<string, ReactNode> = {
  plus: <path d="M12 5v14M5 12h14" />,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>,
  chat: <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z" />,
  menu: <path d="M4 6h16M4 12h16M4 18h16" />,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  chevDown:<path d="m6 9 6 6 6-6" />,
  arrowDown: <path d="M12 5v14M6 13l6 6 6-6" />,
  chevRight:<path d="m9 6 6 6-6 6" />,
  gear: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" /></>,
  file: <><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" /><path d="M14 3v5h5" /></>,
  folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />,
  refresh: <><path d="M21 12a9 9 0 0 1-15.5 6.3L3 16" /><path d="M3 12a9 9 0 0 1 15.5-6.3L21 8" /><path d="M21 3v5h-5M3 21v-5h5" /></>,
  panel: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></>,
  code: <path d="m8 7-5 5 5 5M16 7l5 5-5 5" />,
  send: <path d="M5 12h14M13 6l6 6-6 6" />,
  stop: <rect x="6" y="6" width="12" height="12" rx="2" />,
  pencil: <path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16Z" />,
  trash: <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></>,
  branch: <><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="7" r="2" /><path d="M6 7v10M18 9a6 6 0 0 1-6 6H8" /></>,
  terminal: <><path d="m5 8 4 4-4 4M12 17h7" /></>,
  flag: <path d="M5 21V4h11l-2 4 2 4H5" />,
  bot: <><rect x="4" y="8" width="16" height="12" rx="3" /><path d="M12 8V4M9 4h6" /><circle cx="9" cy="14" r="1" /><circle cx="15" cy="14" r="1" /></>,
  lock: <><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></>,
  image: <><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="10" r="2" /><path d="m21 16-5-5-9 9" /></>,
  x: <path d="M6 6l12 12M18 6 6 18" />,
  upload:<><path d="M12 15V4M7 9l5-5 5 5" /><path d="M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" /></>,
};

export function Icon({ name, size = 16, className }: { name: keyof typeof P | string; size?: number; className?: string }) {
  return (
    <svg className={`ico${className ? ` ${className}` : ''}`} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {P[name]}
    </svg>
  );
}

/** Assistant logo: the melon (public/melon.png, from assets/melon.png, cropped to the slice), shown in its own colours. */
export function Spark({ size = 16 }: { size?: number }) {
  return <img className="spark" src="/melon.png?v=2" alt="" width={size} height={size} aria-hidden="true" draggable={false} />;
}

/** Codex chats: a terminal prompt in a dark rounded tile, so they are told apart from Claude at a glance. */
export function CodexMark({ size = 16 }: { size?: number }) {
  return (
    <svg className="codex-mark" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="1" y="1" width="22" height="22" rx="6" fill="#111827" />
      <path d="m7 8.5 3.5 3.5L7 15.5M12.5 16H17" fill="none" stroke="#fff" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Claude's starburst in its terracotta colour; used only in the AI picker (the chat itself keeps the melon). */
export function ClaudeMark({ size = 16 }: { size?: number }) {
  const rays = Array.from({ length: 12 }, (_, i) => i * 30);
  return (
    <svg className="claude-mark" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      {rays.map((a, i) => (
        <rect key={a} x="11" y={i % 2 ? 2.6 : 1.2} width="2" height={i % 2 ? 8.4 : 9.8} rx="1" fill="#D97757" transform={`rotate(${a + (i % 3) * 4} 12 12)`} />
      ))}
      <circle cx="12" cy="12" r="2.4" fill="#D97757" />
    </svg>
  );
}

/** The logo of a conversation's engine. */
export function AgentMark({ engine, size = 16 }: { engine?: string; size?: number }) {
  return engine === 'codex' ? <CodexMark size={size} /> : <Spark size={size} />;
}
