import { useState } from 'react';

const SearchIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
  </svg>
);

// Search box that stays a search icon until clicked. It stays open while it holds text,
// collapses again when it loses focus empty; Escape clears it and collapses.
export default function SearchToggle({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  const [open, setOpen] = useState(false);
  if (!open && !value) {
    return (
      <button className="btn search-toggle" onClick={() => setOpen(true)} title="Search">
        <SearchIcon /><span className="sr-only">Search</span>
      </button>
    );
  }
  return (
    <input className="search-input" autoFocus={open} placeholder={placeholder} value={value}
      onChange={(e) => onChange(e.target.value)}
      onFocus={() => setOpen(true)}
      onBlur={() => { if (!value) setOpen(false); }}
      onKeyDown={(e) => { if (e.key === 'Escape') { onChange(''); setOpen(false); (e.target as HTMLInputElement).blur(); } }} />
  );
}
