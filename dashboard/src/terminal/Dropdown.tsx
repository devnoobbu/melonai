// Custom dropdown for the chat toolbar (AI, Model, Mode): the native <select> list is drawn by the OS and ignores the dashboard theme.
import { ReactNode, useEffect, useRef, useState } from 'react';
import { Icon } from './icons';

export interface DropdownOption { value: string; label: string; hint?: string; disabled?: boolean; icon?: ReactNode }

export function Dropdown({ value, options, onChange, label, icon, title, className }: {
  value: string; options: DropdownOption[]; onChange: (value: string) => void;
  label?: string; icon?: ReactNode; title?: string; className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const root = useRef<HTMLDivElement>(null);
  const current = options.find((o) => o.value === value);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  const openMenu = () => { setActive(options.findIndex((o) => o.value === value)); setOpen(true); };
  const pick = (o: DropdownOption) => { if (o.disabled) return; setOpen(false); if (o.value !== value) onChange(o.value); };
  const move = (dir: 1 | -1) => {
    let i = active;
    for (let n = 0; n < options.length; n++) { i = (i + dir + options.length) % options.length; if (!options[i].disabled) break; }
    setActive(i);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { setOpen(false); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!open) openMenu(); else move(e.key === 'ArrowDown' ? 1 : -1); return; }
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!open) openMenu(); else if (options[active]) pick(options[active]); }
  };

  return (
    <div ref={root} className={`pick dd${open ? ' open' : ''}${className ? ` ${className}` : ''}`} title={title} onKeyDown={onKey}>
      <button type="button" className="dd-btn" aria-haspopup="listbox" aria-expanded={open} onClick={() => (open ? setOpen(false) : openMenu())}>
        {icon}
        {label && <span className="pick-label">{label}</span>}
        <span className="dd-value">{current?.label ?? value}</span>
      </button>
      <Icon name="chevDown" size={14} className="pick-chev" />
      {open && (
        <ul className="dd-menu" role="listbox">
          {options.map((o, i) => (
            <li key={o.value} role="option" aria-selected={o.value === value} aria-disabled={o.disabled}
              className={`dd-item${o.value === value ? ' sel' : ''}${i === active ? ' act' : ''}${o.disabled ? ' off' : ''}`}
              onMouseEnter={() => !o.disabled && setActive(i)} onClick={() => pick(o)}>
              {o.icon && <span className="dd-ico">{o.icon}</span>}
              <span className="dd-text"><span className="dd-name">{o.label}</span>{o.hint && <span className="dd-hint">{o.hint}</span>}</span>
              {o.value === value && <Icon name="check" size={14} className="dd-check" />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
