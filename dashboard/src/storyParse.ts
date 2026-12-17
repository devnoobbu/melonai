// "Paste to fill" for the User stories page: split text copied from Jira, an email or the BRD into the story fields.
// Plain heuristics in the browser (nothing is sent anywhere); the tester checks the result before saving.

export interface ParsedStory {
  code?: string; title?: string; story?: string; criteria: string[];
  in_scope?: string; out_scope?: string; notes?: string;
}

type Section = 'story' | 'criteria' | 'in_scope' | 'out_scope' | 'notes' | 'title';

const HEADINGS: [RegExp, Section][] = [
  [/^(acceptance criteria|acceptance criterion|criteria|acs?|definition of done)$/i, 'criteria'],
  [/^(out of scope|not in scope|exclusions?|excluded)$/i, 'out_scope'],
  [/^(in scope|scope|inclusions?|included)$/i, 'in_scope'],
  [/^(notes?|open questions?|questions?|assumptions?|dependencies|remarks?|comments?)$/i, 'notes'],
  [/^(user story|story|description|narrative|details?)$/i, 'story'],
  [/^(title|summary|story title|name|subject)$/i, 'title'],
];

const CODE = /\b(?!AC-?\d)([A-Z][A-Z0-9]*-\d+)\b/;
const BULLET = /^\s*(?:[-*•·▪◦]|\d+[.)]|[a-z][.)]|\(?\d+\)|AC\s*-?\s*\d+\s*[:.)-]?)\s+/i;
const GWT = /^\s*(given|when|then|and|but)\b/i;

// "**Acceptance Criteria:** text" -> heading + inline rest
function heading(line: string): { section: Section; rest: string } | null {
  const plain = line.replace(/^\s*#+\s*/, '').replace(/[*_]/g, '').trim();
  const m = /^([^:]{2,40}?)\s*:\s*(.*)$/.exec(plain);
  const name = (m ? m[1] : plain).trim();
  for (const [re, section] of HEADINGS) if (re.test(name)) return { section, rest: m ? m[2].trim() : '' };
  return null;
}

/** Split a criteria block into items: bullets / numbers / "AC1:" start an item, Given starts one, the rest continues it. */
function splitCriteria(lines: string[]): string[] {
  const items: string[] = [];
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const bullet = BULLET.test(line);
    const given = /^\s*given\b/i.test(line);
    const cont = !bullet && !given && items.length > 0 && (GWT.test(line) || /^\s{2,}/.test(raw) || !/[.!?:]$/.test(items[items.length - 1]));
    const text = line.replace(BULLET, '').trim();
    if (cont) items[items.length - 1] += '\n' + text;
    else items.push(text);
  }
  return items.map((s) => s.trim()).filter(Boolean);
}

export function parseStoryText(input: string): ParsedStory {
  const text = input.replace(/\r\n?/g, '\n').trim();
  const out: ParsedStory = { criteria: [] };
  if (!text) return out;
  out.code = CODE.exec(text)?.[1];

  const buckets: Record<Section, string[]> = { story: [], criteria: [], in_scope: [], out_scope: [], notes: [], title: [] };
  const lead: string[] = []; // text before the first heading
  let current: Section | null = null;
  for (const line of text.split('\n')) {
    const h = heading(line);
    if (h) {
      current = h.section; if (h.rest) buckets[current].push(h.rest);
      if (current === 'title' && h.rest) current = null; // a title is one line
      continue;
    }
    (current ? buckets[current] : lead).push(line);
  }

  // "As a ... I want ... so that ..." anywhere in the text is the story.
  const asA = /(?:^|\n)\s*(as an? [\s\S]+?\bi (?:want|need|can|should|would like)[\s\S]+?)(?:\n\s*\n|$)/i.exec(text);
  const join = (l: string[]) => l.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  out.story = join(buckets.story) || asA?.[1].replace(/\s*\n\s*/g, ' ').trim() || undefined;

  // Title: an explicit "Title:" line, else a short first line of the lead that is not the story itself.
  const firstLead = lead.find((l) => l.trim())?.trim();
  const fromLead = firstLead && firstLead.length <= 140 && !/^as an? /i.test(firstLead) && !GWT.test(firstLead) ? firstLead : undefined;
  const title = join(buckets.title).split('\n')[0] || fromLead;
  if (title) out.title = title.replace(/^[#*\s]+|[*\s]+$/g, '').replace(new RegExp(`^\\[?${out.code ?? '\\0'}\\]?\\s*[-:|–]?\\s*`), '').trim() || undefined;

  // Criteria: the criteria section, or Given/When/Then blocks found in the lead when there is no such section.
  out.criteria = splitCriteria(buckets.criteria);
  if (!out.criteria.length && lead.some((l) => /^\s*given\b/i.test(l))) out.criteria = splitCriteria(lead.filter((l) => GWT.test(l) || BULLET.test(l)));

  // Lead text that is not the title or the story goes to the story (if empty) so nothing pasted is lost.
  if (!out.story) {
    const rest = join(lead.filter((l) => l.trim() !== firstLead || !fromLead).filter((l) => !GWT.test(l)));
    if (rest) out.story = rest;
  }
  out.in_scope = join(buckets.in_scope) || undefined;
  out.out_scope = join(buckets.out_scope) || undefined;
  out.notes = join(buckets.notes) || undefined;
  return out;
}
