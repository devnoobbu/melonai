import { Engine } from './client';
import { AgentMark, Icon } from './icons';

export function Speaker({ user, name, at, auto, engine }: { user: boolean; name: string; at: string; auto?: boolean; engine?: Engine }) {
  return (
    <div className={`speaker${user ? ' you' : ''}`}>
      <span className={`avatar${user ? (auto ? ' auto' : ' logo') : ''}`}>{user ? (auto ? <Icon name="bot" size={17} /> : <img src="/vlogo.png" alt="" />) : <AgentMark engine={engine} size={18} />}</span>
      <b>{name}</b>
      <span className="muted small">{new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
    </div>
  );
}
