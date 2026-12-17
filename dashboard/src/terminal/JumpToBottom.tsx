// "Jump to latest" arrow, shown once the user scrolls up to read older messages (the scrolling itself is in MessageList).
import { Icon } from './icons';

/** Render right after the scrolling message list; the zero-height anchor lets the arrow float over the list's bottom edge. */
export function JumpToBottom({ show, onClick }: { show: boolean; onClick: () => void }) {
  return (
    <div className="jump-anchor">
      <button className={`jump-bottom${show ? ' show' : ''}`} title="Jump to the latest message" aria-label="Jump to the latest message" tabIndex={show ? 0 : -1} onClick={onClick}>
        <Icon name="arrowDown" size={18} />
      </button>
    </div>
  );
}
