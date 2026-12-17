// Recognising the subscription's session / usage limit in what Claude Code reports, and when it lifts.
// Real text: "You've hit your session limit · resets 11:20pm (Asia/Manila)". "Context limit reached" is a different problem.

const LIMIT_TEXT = /hit your\b.*\blimit|\b(session|usage|weekly|\d+-hour)\s+limit\b/i;
const RESET_TEXT = /\bresets?\s+(?:at\s+|on\s+)?(?:([a-z]{3,9})\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export const isLimitText = (text: string) => LIMIT_TEXT.test(text);

/** The next moment matching "resets 11pm" / "resets Nov 12, 3pm". The CLI writes it in the laptop's own time zone. */
export function parseResetTime(text: string, now = Date.now()): number | null {
  const m = RESET_TEXT.exec(text);
  if (!m) return null;
  const d = new Date(now);
  d.setHours((Number(m[3]) % 12) + (m[5].toLowerCase() === 'pm' ? 12 : 0), Number(m[4] ?? 0), 0, 0);
  if (m[1]) {
    const month = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
    if (month < 0) return null;
    d.setMonth(month, Number(m[2]));
    if (d.getTime() <= now) d.setFullYear(d.getFullYear() + 1);
  } else if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** When the limit lifts: the CLI's rate-limit event if it has a future time, else the time in its message, else unknown. */
export function limitResetTime(text: string, event: any, now = Date.now()): number | null {
  const fromEvent = Number(event?.resetsAt) * 1000;
  return fromEvent > now ? fromEvent : parseResetTime(text, now);
}
