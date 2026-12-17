import { QA_PORT, UI_PORT } from './config';

/** Where the user is looking (sent with every message, not shown in the chat): dev server with live reload, or the built copy. */
export function viewerContext(origin?: string) {
  const m = origin?.match(/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]):(\d+)$/);
  if (!m) return '';
  const port = Number(m[2]);
  const kind = port === UI_PORT ? 'the Vite dev server (changes in dashboard/src show immediately)'
    : port === QA_PORT ? 'the BUILT copy served by the QA API (UI changes only show after "npm run dashboard:build" and a hard refresh, Ctrl+Shift+R)'
      : 'a local page';
  return `

<dashboard-context>The user is looking at the dashboard at ${origin}, which is ${kind}. Verify UI changes there (ai-terminal/tools/check-ui.cjs --url ${origin}).</dashboard-context>`;
}
