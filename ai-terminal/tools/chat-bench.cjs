#!/usr/bin/env node
/**
 * Performance benchmark for the AI Terminal chat (dashboard/src/terminal). Opens the dashboard in headless Chromium with the
 * AI Terminal service FAKED inside the page (fetch is overridden for the service URL; the event stream is pushed from the
 * test), so it can load synthetic conversations of any size without touching data/ai-terminal or any real chat.
 *
 *   node ai-terminal/tools/chat-bench.cjs --url http://localhost:5173 --sizes 50,100,500,1000,5000,10000 --label after
 *
 * Per size it measures: time to show the conversation, mounted DOM nodes, JS heap, typing latency (keydown -> next frame)
 * and React render time per keystroke, a 20 000-character paste, typing after the paste, typing while a reply streams in,
 * scrolling to the top, loading older messages (when the UI offers it) and switching conversations.
 * Results are printed and saved as JSON under data/ai-terminal/ui-checks/. Read-only for the QA data.
 */
const path = require('node:path');
const fs = require('node:fs');

const args = process.argv.slice(2);
const opt = { url: 'http://localhost:5173', sizes: [50, 100, 500, 1000, 5000, 10000], label: 'run', timeout: 180000 };
for (let i = 0; i < args.length; i++) {
  const a = args[i], v = args[i + 1];
  if (a === '--url') { opt.url = v; i++; }
  else if (a === '--sizes') { opt.sizes = v.split(',').map(Number); i++; }
  else if (a === '--label') { opt.label = v; i++; }
  else if (a === '--help') { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
}
const ROOT = path.resolve(__dirname, '..', '..');
const OUT = path.join(process.env.AI_TERMINAL_DATA_DIR ? path.resolve(process.env.AI_TERMINAL_DATA_DIR) : path.join(ROOT, 'data', 'ai-terminal'), 'ui-checks');

// ---- the fake service, injected before the page's own scripts ----
function fakeService({ n, svc }) {
  const lines = (k, w) => Array.from({ length: k }, (_, i) => `  const value${i} = await page.locator('#field-${i}').textContent(); // ${w} ${i}`).join('\n');
  function makeItems(count, prefix) {
    const out = [];
    const t0 = Date.parse('2026-10-01T08:00:00Z');
    for (let i = 0; out.length < count; i++) {
      const at = () => new Date(t0 + out.length * 7000).toISOString();
      const id = () => `${prefix}${out.length}`;
      const turn = [
        { kind: 'user', text: `Question ${i}: why does TC-${100 + i} fail on the Customers screen? The run log says the locator timed out after 30s and the list was still loading. Please check the page object and suggest a fix.` },
        { kind: 'assistant', text: `I checked **TC-${100 + i}** and the customer list.\n\nThe list loads slowly in Dev, so the locator times out before the rows render. Steps:\n\n1. Wait for the list request to finish\n2. Then read the first row\n3. Assert the \`name\` column\n\n\`\`\`ts\n${lines(10, 'step')}\n\`\`\`\n\nSee [the README](https://example.test/readme) for the slow-list quirk.` },
        { kind: 'tool', toolUseId: `tu${i}a`, name: 'Read', input: { file_path: 'D:/automation/melon-qa/tests/pages/CustomerPage.ts' }, status: 'done', result: 'file contents …' },
        { kind: 'tool', toolUseId: `tu${i}b`, name: 'Edit', input: { file_path: 'D:/automation/melon-qa/tests/pages/CustomerPage.ts', old_string: lines(15, 'old'), new_string: lines(15, 'new') }, status: 'done', result: 'ok' },
        { kind: 'tool', toolUseId: `tu${i}c`, name: 'Bash', input: { command: `npx playwright test tests/customers.spec.ts -g TC-${100 + i}`, description: 'Run the spec' }, status: 'done', result: '1 passed (12.3s)\n'.repeat(20) },
        { kind: 'assistant', text: `Fixed. Summary:\n\n| File | Change |\n|---|---|\n| CustomerPage.ts | wait for list |\n| customers.spec.ts | none |\n\nThe test passes now.` },
        { kind: 'result', ok: true, durationMs: 42000, costUsd: 0.05, turns: 6 },
      ];
      for (const it of turn) { if (out.length >= count) break; out.push({ id: id(), at: at(), ...it }); }
    }
    return out;
  }
  const meta = (id, title, items) => ({ id, title, createdAt: items[0]?.at ?? new Date().toISOString(), updatedAt: new Date(Date.now() - (id === 'benchA' ? 0 : 60000)).toISOString(), engine: 'claude', model: '', mode: 'dev', permissionMode: 'default', sessionId: null, resolvedModel: null, costUsd: 0, preview: 'Question 0', itemCount: items.length, auto: null });
  const convs = { benchA: { ...meta('benchA', 'Bench A', []), items: makeItems(n, 'a') }, benchB: { ...meta('benchB', 'Bench B', []), items: makeItems(30, 'b') } };
  for (const c of Object.values(convs)) Object.assign(c, meta(c.id, c.title, c.items));
  const session = { status: 'idle', pid: null, rateLimit: null, tasks: [] };
  const cli = { installed: true, path: 'claude', source: 'bench', version: '1.0.0', launches: true, error: null, auth: { loggedIn: true, method: 'bench', subscriptionType: 'max', provider: 'anthropic' }, authError: null, platform: 'win32' };
  const config = { cliPath: '', defaultModel: '', defaultEngine: 'claude', codexPath: '', codexDefaultModel: '', defaultMode: 'dev', defaultPermissionMode: 'default', autoRestart: false, workingDir: 'D:/bench', idleMinutes: 30 };
  window.__bench = { convs, requests: [], seq: 0, sse: null };
  const enc = new TextEncoder();
  window.__push = (ev) => { const b = window.__bench; if (b.sse) b.sse.enqueue(enc.encode(`data: ${JSON.stringify({ seq: ++b.seq, ...ev })}\n\n`)); };
  const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
  const real = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (!url.startsWith(svc)) return real(input, init);
    const u = new URL(url);
    const p = u.pathname;
    window.__bench.requests.push(`${init?.method ?? 'GET'} ${p}${u.search}`);
    if (p === '/handshake') return json({ token: 't', bootId: 'bench' });
    if (p === '/events') return new Response(new ReadableStream({ start(c) { window.__bench.sse = c; } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    if (p === '/state') return json({ bootId: 'bench', seq: window.__bench.seq, pid: 1, supervised: false, conversations: Object.values(convs).map(({ items, ...m }) => ({ ...m, itemCount: items.length })), sessions: {}, ops: [], notifications: [], config, usage: null, codexUsage: null });
    const m = p.match(/^\/conversations\/(\w+)$/);
    if (m && convs[m[1]]) {
      const c = convs[m[1]];
      const limit = Number(u.searchParams.get('limit') || 0), before = u.searchParams.get('before');
      let end = c.items.length;
      if (before) { const i = c.items.findIndex((x) => x.id === before); end = i < 0 ? 0 : i; }
      const start = limit ? Math.max(0, end - limit) : 0;
      return json({ ...c, items: c.items.slice(start, end), olderCount: start, changedFiles: [], session });
    }
    if (p === '/setup/status') return json({ cli, service: { running: true, pid: 1, port: 3002, supervised: false, bootId: 'bench' }, supervisor: { running: false, mode: null, services: [] }, config });
    if (p === '/setup/codex/status') return json({ cli, config });
    if (p === '/models') return json({ models: [] });
    if (p === '/runtime') return json({ supervisor: null, services: [], activeAutomationRunId: null, activeClaudeSessions: 0, autoRestart: false });
    if (p === '/project') return json({ name: 'bench', root: 'D:/automation/melon-qa', git: { isRepo: false, root: null, branch: null, changes: [] }, recent: [] });
    if (p === '/context/docs') return json({ docs: [], allowed: [], maxBytes: 0 });
    return json({});
  };
  localStorage.setItem('melon-dashboard:tab', '"ai"');
  localStorage.setItem('melon-dashboard:ai.active', '"benchA"');
  localStorage.setItem('melon-dashboard:ai.draft', '""');
  // React commit times (dev build: the root fiber's actualDuration), read through a minimal DevTools hook.
  window.__commits = [];
  let rid = 0;
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map(), supportsFiber: true,
    inject(r) { this.renderers.set(++rid, r); return rid; },
    onCommitFiberRoot(_id, root) { window.__commits.push({ t: performance.now(), d: root.current.actualDuration ?? 0 }); },
    onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, onScheduleFiberRoot() {}, checkDCE() {},
  };
  // keydown -> next painted frame
  window.__lat = [];
  document.addEventListener('keydown', () => { const t = performance.now(); requestAnimationFrame(() => setTimeout(() => window.__lat.push(performance.now() - t), 0)); }, true);
}

const stats = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const r = (x) => Math.round(x * 10) / 10;
  return { n: a.length, avg: r(a.reduce((x, y) => x + y, 0) / a.length), p95: r(s[Math.floor(s.length * 0.95)] ?? s[s.length - 1]), max: r(s[s.length - 1]) };
};

async function benchOne(browser, n) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 300)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|net::/.test(m.text())) errors.push(m.text().slice(0, 300)); });
  await page.addInitScript(fakeService, { n, svc: 'http://127.0.0.1:3002' });
  const r = { size: n };
  const lastId = `a${n - 1}`;
  page.setDefaultTimeout(opt.timeout);

  // 1. open (= refresh and restore)
  await page.goto(opt.url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(`[id="item-${lastId}"]`, { state: 'attached' });
  await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => setTimeout(res, 0))));
  r.openMs = Math.round(await page.evaluate(() => performance.now()));
  await page.waitForTimeout(1500); // let the dictionary and side panels settle
  r.msgsDomNodes = await page.evaluate(() => document.querySelectorAll('.ai-term .msgs *').length);
  r.pageDomNodes = await page.evaluate(() => document.getElementsByTagName('*').length);
  r.heapMB = await page.evaluate(() => { globalThis.gc?.(); return Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1048576 * 10) / 10; });
  r.conversationRequests = await page.evaluate(() => window.__bench.requests.filter((q) => q.startsWith('GET /conversations/')));

  const ta = page.locator('.ai-term .composer textarea');
  const typing = async (text, delay = 25) => {
    await page.evaluate(() => { window.__lat = []; window.__commitsFrom = window.__commits.length; });
    await ta.pressSequentially(text, { delay });
    await page.waitForTimeout(150);
    return page.evaluate(() => ({ lat: window.__lat, commit: window.__commits.slice(window.__commitsFrom).map((c) => c.d) }));
  };
  const clear = async () => { await ta.focus(); await page.keyboard.press('Control+A'); await page.keyboard.press('Delete'); await page.waitForTimeout(200); };

  // 2. type continuously
  await ta.click();
  const t1 = await typing('The customer list test still fails after the fix, can you check it again please');
  r.typing = { latencyMs: stats(t1.lat), renderMsPerKey: Math.round(t1.commit.reduce((a, b) => a + b, 0) / t1.lat.length * 10) / 10 };

  // 3. paste a large block, then keep typing
  r.pasteMs = await page.evaluate(() => new Promise((res) => {
    const el = document.querySelector('.ai-term .composer textarea');
    el.focus();
    const text = Array.from({ length: 250 }, (_, i) => `Line ${i}: the quick brown fox jumps over teh lazy dog near the customer table.`).join('\n');
    const t = performance.now();
    document.execCommand('insertText', false, text);
    requestAnimationFrame(() => setTimeout(() => res(Math.round(performance.now() - t)), 0));
  }));
  const t2 = await typing(' and one more line after the paste');
  r.typingAfterPaste = { latencyMs: stats(t2.lat), renderMsPerKey: Math.round(t2.commit.reduce((a, b) => a + b, 0) / t2.lat.length * 10) / 10 };
  await clear();

  // 7/8. a long reply streams in (400 deltas, 10 ms apart) while the user types
  await page.evaluate(() => {
    window.__push({ type: 'conv.status', convId: 'benchA', status: 'running', pid: 1 });
    window.__push({ type: 'item.add', convId: 'benchA', item: { id: 'stream1', kind: 'assistant', at: new Date().toISOString(), text: '', streaming: true } });
    window.__streamDone = new Promise((res) => {
      let k = 0;
      const t = setInterval(() => {
        window.__push({ type: 'item.delta', convId: 'benchA', itemId: 'stream1', text: k === 399 ? 'END-OF-REPLY' : k % 40 === 39 ? '\n\n- a list item with `code`\n' : `word${k} **bold** text. ` });
        if (++k >= 400) { clearInterval(t); res(); }
      }, 10);
    });
    window.__streamCommitsFrom = window.__commits.length;
  });
  await ta.click();
  const t3 = await typing('typing while the reply streams in, it should stay smooth');
  await page.evaluate(() => window.__streamDone);
  // how long after the last token the reply is fully on screen (the UI may lag behind the stream)
  const tc = Date.now();
  const shown = await page.waitForFunction(() => document.getElementById('item-stream1')?.textContent?.includes('END-OF-REPLY'), null, { timeout: 120000 }).then(() => true, () => false);
  const catchUpMs = Date.now() - tc;
  r.typingWhileStreaming = { latencyMs: stats(t3.lat), renderMsPerKey: Math.round(t3.commit.reduce((a, b) => a + b, 0) / t3.lat.length * 10) / 10 };
  const sc = await page.evaluate(() => { const c = window.__commits.slice(window.__streamCommitsFrom).map((x) => x.d); return { commits: c.length, totalRenderMs: Math.round(c.reduce((a, b) => a + b, 0)) }; });
  r.streaming = { ...sc, fullyShown: shown, catchUpMsAfterLastToken: catchUpMs };
  await page.evaluate(() => { window.__push({ type: 'item.update', convId: 'benchA', itemId: 'stream1', patch: { streaming: false } }); window.__push({ type: 'conv.status', convId: 'benchA', status: 'idle', pid: null }); });
  await clear();

  // 4. scroll to the top of what is loaded, one and a half screens at a time
  r.scroll = await page.evaluate(async () => {
    const el = document.querySelector('.ai-term .msgs');
    const frame = () => new Promise((res) => requestAnimationFrame(() => setTimeout(res, 0)));
    const times = [];
    for (let i = 0; i < 400 && el.scrollTop > 0; i++) {
      const t = performance.now();
      el.scrollTop = Math.max(0, el.scrollTop - el.clientHeight * 1.5);
      await frame();
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    return { steps: times.length, avgFrameMs: Math.round(times.reduce((a, b) => a + b, 0) / Math.max(1, times.length) * 10) / 10, maxFrameMs: Math.round(times[times.length - 1] ?? 0) };
  });

  // 5/6. older messages: expand the collapsed history, then load batches by scrolling to the top
  const show = page.locator('.ai-term .older-bar button').filter({ hasText: 'Show older' });
  if (await show.count()) {
    const t0 = Date.now();
    await show.click();
    let batches = 0;
    const loadTimes = [];
    for (let i = 0; i < 400; i++) {
      const before = await page.evaluate(() => window.__bench.requests.length);
      const tb = Date.now();
      await page.evaluate(() => { document.querySelector('.ai-term .msgs').scrollTop = 0; });
      const more = await page.waitForFunction((b) => window.__bench.requests.length > b || !document.querySelector('.ai-term .older-bar'), before, { timeout: 3000 }).then(() => true, () => false);
      if (!more) break;
      if (!(await page.locator('.ai-term .older-bar').count())) break;
      await page.waitForFunction(() => !document.querySelector('.ai-term .older-bar.loading'), null, { timeout: 10000 });
      loadTimes.push(Date.now() - tb);
      batches++;
      if (batches >= 12) break; // enough to measure; a full 10 000-item walk is not needed
    }
    await page.waitForTimeout(300);
    r.olderLoading = { batches, batchMs: stats(loadTimes), totalMs: Date.now() - t0, msgsDomNodes: await page.evaluate(() => document.querySelectorAll('.ai-term .msgs *').length) };
  } else r.olderLoading = 'not offered (everything is loaded at once)';

  // 9. switch conversations and back
  const sw = async (title, id) => { const t = Date.now(); await page.locator('.hist-full .hist-row').filter({ hasText: title }).click(); await page.waitForSelector(`[id="item-${id}"]`, { state: 'attached' }); return Date.now() - t; };
  r.switchMs = { toSmall: await sw('Bench B', 'b29'), backToLarge: await sw('Bench A', lastId) };
  r.errors = errors;
  await page.close();
  return r;
}

module.exports = { fakeService };
if (require.main === module) (async () => {
  let chromium;
  try { ({ chromium } = require(require.resolve('@playwright/test', { paths: [ROOT] }))); }
  catch { console.error('Playwright is not installed (npm install in the project root).'); process.exit(2); }
  const browser = await chromium.launch({ headless: true, args: ['--js-flags=--expose-gc', '--enable-precise-memory-info'] });
  const results = [];
  try {
    for (const n of opt.sizes) {
      process.stderr.write(`size ${n}… `);
      try { results.push(await benchOne(browser, n)); process.stderr.write('done\n'); }
      catch (e) { results.push({ size: n, failed: String(e.message).slice(0, 400) }); process.stderr.write(`FAILED: ${String(e.message).slice(0, 200)}\n`); }
    }
  } finally { await browser.close(); }
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, `chat-bench-${opt.label}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify({ label: opt.label, url: opt.url, at: new Date().toISOString(), results }, null, 2));
  console.log(JSON.stringify(results, null, 1));
  console.log(`\nsaved ${file}`);
})();
