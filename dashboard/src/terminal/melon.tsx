import { useEffect, useState } from 'react';
import type { Engine } from './client';

// Just for fun: Claude's status lines get the melon treatment (the spinner is already the thinking melon).
// "Waiting for your approval" stays serious on purpose, and Codex keeps its plain labels.
export const MELON_LABEL: Record<string, string> = {
  idle: 'Ripe and ready 🍉',
  starting: 'Waking up the melon…',
  stopping: 'Putting the melon back in the fridge…',
  background: 'Melon is still juicing in the background…',
};

export const MELON_WORKING = [
  'Melon-ating on your request… 🍉',
  'Consulting the seeds…',
  'Thinking really hard (melon-choly but focused)…',
  'Juicing the codebase…',
  'Spitting out seeds, keeping the logic…',
  'Ripening your answer…',
  "Knock knock. Who's there? A melon, still working.",
  'Rind-ing through the files…',
  'This is un-be-melon-ably complex…',
  'Slicing the problem into wedges…',
];

const ROTATE_MS = 60_000;

/** The status text; while Claude works it rotates through the melon lines once a minute. */
export function StatusText({ status, engine, label }: { status: string; engine?: Engine; label: string }) {
  const melon = engine !== 'codex';
  const rotating = melon && status === 'running';
  const [i, setI] = useState(() => Math.floor(Math.random() * MELON_WORKING.length));
  useEffect(() => {
    if (!rotating) return;
    const t = setInterval(() => setI((n) => (n + 1 + Math.floor(Math.random() * (MELON_WORKING.length - 1))) % MELON_WORKING.length), ROTATE_MS);
    return () => clearInterval(t);
  }, [rotating]);
  return <>{rotating ? MELON_WORKING[i] : melon ? MELON_LABEL[status] ?? label : label}</>;
}
