// Turns a raw Playwright failure message into plain language a person (or an AI that rewrites the ticket) can follow:
// no selectors, no matcher names, no call logs.

const ANSI = /\u001b\[[0-9;]*m/g;

/** Text without colour codes, trimmed and cut to n characters (for prompts, history lines and reports). */
export const clip = (s: unknown, n = 1500) => String(s ?? '').replace(ANSI, '').trim().slice(0, n);

/** "getByRole('button', { name: 'Add transaction' })" -> `the "Add transaction" button` */
export function describeLocator(locator: string): string {
  const l = locator.replace(/\s+/g, ' ').trim();
  const inDialog = /alertdialog|getByRole\('dialog'/.test(l) ? ' in the open dialog' : '';
  const last = [...l.matchAll(/getBy(Role|Text|Label|Placeholder)\(\s*(?:'([^']*)'|\/(.+?)\/[a-z]*)\s*(?:,\s*\{\s*name:\s*(?:'([^']*)'|\/(.+?)\/[a-z]*)[^}]*\})?\s*\)/g)].pop();
  if (!last) return 'the element';
  const [, kind, roleOrText, roleOrTextRe, name, nameRe] = last;
  const clean = (s?: string) => (s ?? '').replace(/\\\//g, '/').replace(/\\([.()|?+*])/g, '$1').replace(/^\^|\$$/g, '');
  const label = clean(name ?? nameRe) || clean(roleOrText ?? roleOrTextRe);
  const role = kind === 'Role' ? clean(roleOrText ?? roleOrTextRe) : 'text';
  const noun: Record<string, string> = { textbox: 'text field', alertdialog: 'dialog', row: 'table row', cell: 'table cell', menuitem: 'menu item', tab: 'tab' };
  if (kind !== 'Role') return `the text "${label}"${inDialog}`;
  if (role === 'alertdialog' || role === 'dialog') return 'the dialog';
  if (role === 'row') return `the table row for ${label ? `"${label}"` : 'the record'}`;
  return `the ${label ? `"${label}" ` : ''}${noun[role] ?? role}${inDialog}`;
}

const shorten = (s: string, n = 220) => (s.length > n ? s.slice(0, n) + '…' : s);
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1) + (/[.!?]$/.test(s) ? '' : '.');

export interface Failure {
  /** What went wrong, in one or two plain sentences. */
  observed: string;
  /** Observed behaviour plus the rule that was not met. */
  actual: string;
  /** The rule the test was checking, when the test states it (e.g. "Viewer must not add transactions"). */
  rule: string | null;
  /** Short phrase for ticket titles. */
  short: string;
}

export function describeFailure(rawError: string | null): Failure {
  const text = String(rawError ?? '').replace(ANSI, '').trim();
  const lines = text.split('\n').map((l) => l.trimEnd());
  const first = (lines.find((l) => l.trim()) ?? '').replace(/^\w*Error:\s*/, '').trim();
  const isMatcherLine = /^expect\(/.test(first);
  const rule = first && !isMatcherLine ? first : null;
  const body = isMatcherLine ? text : lines.slice(lines.findIndex((l) => l.trim()) + 1).join('\n');

  const matcher = body.match(/expect\((\w+)\)\.(not\.)?(\w+)\(/);
  const target = matcher?.[1] ?? '';
  const neg = !!matcher?.[2];
  const name = matcher?.[3] ?? '';
  const locator = body.match(/Locator:\s*(.+)/)?.[1] ?? '';
  const el = locator ? describeLocator(locator) : 'the element';
  const grab = (label: string) => body.match(new RegExp(`${label}[^:\\n]*:\\s*(.+)`))?.[1]?.trim().replace(/^"|"$/g, '');

  let observed = '';
  let short = '';
  const key = `${neg ? 'not.' : ''}${name}`;
  switch (key) {
    case 'toBeHidden':
      observed = `${el} is displayed, but it should not be shown`;
      short = `${el.replace(/^the /, '')} is displayed when it should be hidden`;
      break;
    case 'toBeVisible':
      if (rule && el === 'the dialog') {
        // In these checks the dialog is expected to stay open (with an error) when the entry is refused.
        observed = `${rule.replace(/\.$/, '')}. This did not happen: the form was closed, so the entry was accepted instead of being refused with an error`;
        short = rule.replace(/\.$/, '');
        break;
      }
      observed = `${el} was not displayed (not found on the screen)`;
      short = `${el.replace(/^the /, '')} is not displayed`;
      break;
    case 'toBeDisabled':
      observed = `${el} is enabled and can be used, but it should be disabled`;
      short = `${el.replace(/^the /, '')} is enabled when it should be disabled`;
      break;
    case 'toBeEnabled':
      observed = `${el} is disabled, but it should be enabled`;
      short = `${el.replace(/^the /, '')} is disabled`;
      break;
    case 'not.toBeEditable':
      observed = `${el} can be edited, but it should be read-only`;
      short = `${el.replace(/^the /, '')} is editable when it should be read-only`;
      break;
    case 'toBeEditable':
      observed = `${el} is read-only, but it should be editable`;
      short = `${el.replace(/^the /, '')} is read-only`;
      break;
    case 'toContainText':
    case 'toHaveText':
      observed = `${el} does not show "${grab('Expected (?:substring|string|pattern)') ?? ''}". It shows: "${shorten(grab('Received string') ?? '')}"`;
      short = `expected text "${grab('Expected (?:substring|string|pattern)') ?? ''}" is missing`;
      break;
    case 'not.toContainText':
    case 'not.toContain':
      observed = `${target === 'locator' ? el : 'The page content'} contains "${grab('Expected substring') ?? ''}", which should not be there`;
      short = `unexpected text "${grab('Expected substring') ?? ''}" is present`;
      break;
    case 'toHaveURL':
      observed = `The browser ended up on "${grab('Received string') ?? ''}" instead of the expected address (${grab('Expected pattern') ?? ''})`;
      short = 'the user lands on the wrong page';
      break;
    case 'toHaveValue':
      observed = `${el} shows "${shorten(grab('Received string') ?? '')}" instead of the expected value (${grab('Expected pattern') ?? ''})`;
      short = 'a field shows the wrong value';
      break;
    case 'toBeGreaterThanOrEqual':
    case 'toBeLessThan':
      observed = `${rule ? rule.replace(/\.$/, '') + '. ' : ''}The system accepted it (it answered with result ${grab('Received') ?? 'unknown'}) instead of refusing it`;
      short = rule ? rule.replace(/\.$/, '') : 'the system accepted an action it should have refused';
      break;
    case 'toEqual':
    case 'toBe': {
      if (rule) { observed = rule; short = rule.replace(/\.$/, ''); break; }
      const extra = [...body.matchAll(/^\+\s+(.+)$/gm)].map((m) => m[1].trim()).filter((l) => !/^Array \[$|^\]$|^Received/.test(l)).slice(0, 25);
      observed = extra.length
        ? `The result did not match what is expected. Unexpected values: ${extra.join(', ')}`
        : `The result was ${grab('Received') ?? 'different'} but ${grab('Expected') ?? 'something else'} was expected`;
      short = 'the result does not match the expected rule';
      break;
    }
    case 'toBeTruthy':
      observed = `A condition that should hold did not (${rule ?? 'unknown condition'})`;
      short = 'an expected condition did not hold';
      break;
    default:
      observed = shorten(rule ?? first ?? 'The test failed', 300);
      short = 'unexpected behaviour';
  }
  if (el !== 'the dialog' && /Timeout:\s*\d+ms/.test(body) && /element\(s\) not found/.test(body)) observed += '. The element never appeared on the screen';
  const ruleText = rule ? sentence(rule) : null;
  const done = sentence(observed);
  const actual = ruleText && !done.includes(ruleText.replace(/\.$/, '')) ? `${done} Rule that was not met: ${ruleText}` : done;
  return { observed: done, actual, rule: ruleText, short };
}

export const AI_PROMPT = `Rewrite the facts below as a bug ticket for a non-technical QA / business analyst audience.
Rules:
- Use exactly these headings, in this order: Title, Bug Description, Test Scenario, Test Environment, Test Data, Test Steps (numbered), Expected Result, Actual Result, Evidence.
- Write the Title as one plain sentence describing what is wrong for the user (not "test failed").
- Describe only what a person sees and does in the application. Do not mention code, selectors, locators, Playwright, automation, timeouts or HTTP internals.
- Use only the facts given. Do not invent steps, data, screens or causes. If something is unknown, leave it out.
- Keep it short and clear.

FACTS`;
