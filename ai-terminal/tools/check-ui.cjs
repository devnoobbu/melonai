#!/usr/bin/env node
/**
 * UI check for the dashboard, used by Claude in the AI Terminal to SEE the result of a UI change instead of assuming it.
 * Opens the dashboard in headless Chromium, optionally clicks things, then reports console/page errors, screenshots and
 * (with --sample) how a CSS animation/transition really plays: the element is measured at fixed moments by seeking its
 * animations, so the numbers do not depend on machine speed.
 *
 *   node ai-terminal/tools/check-ui.cjs --url http://localhost:5173 --click "AI Terminal" --click "Trash" --sample ".tab-pane" --frames 0,100,200,300,500
 *
 * Options
 *   --url <url>          page to open (default http://localhost:5173)
 *   --click <text>       click the first button / link / tab whose text contains <text> (repeatable, in order)
 *   --sample <selector>  after the last click, measure this element's animations at --frames (ms)
 *   --frames <list>      default 0,100,200,300,500,800
 *   --eval <js>          evaluate a JS expression in the page and print the result
 *   --width/--height     viewport (default 1440x900)
 *   --dark               emulate prefers-color-scheme: dark
 * Screenshots go to data/ai-terminal/ui-checks/<timestamp>/ (open them with the Read tool to look at them).
 * Read-only: it never submits forms or changes data; clicks are limited to the texts you pass.
 */
const path = require('node:path');
const fs = require('node:fs');

const argv = process.argv.slice(2);
const opt = { url: 'http://localhost:5173', click: [], frames: [0, 100, 200, 300, 500, 800], width: 1440, height: 900, dark: false };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i], v = argv[i + 1];
  if (a === '--url') { opt.url = v; i++; }
  else if (a === '--click') { opt.click.push(v); i++; }
  else if (a === '--sample') { opt.sample = v; i++; }
  else if (a === '--frames') { opt.frames = v.split(',').map(Number).filter((n) => n >= 0); i++; }
  else if (a === '--eval') { opt.eval = v; i++; }
  else if (a === '--width') { opt.width = Number(v); i++; }
  else if (a === '--height') { opt.height = Number(v); i++; }
  else if (a === '--dark') opt.dark = true;
  else if (a === '--help' || a === '-h') { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
}
if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(opt.url)) { console.error('Only local dashboard URLs are allowed'); process.exit(2); }

const ROOT = path.resolve(__dirname, '..', '..');
const OUT = path.join(process.env.AI_TERMINAL_DATA_DIR ? path.resolve(process.env.AI_TERMINAL_DATA_DIR) : path.join(ROOT, 'data', 'ai-terminal'), 'ui-checks', new Date().toISOString().replace(/[:.]/g, '-'));

(async () => {
  let chromium;
  try { ({ chromium } = require(require.resolve('@playwright/test', { paths: [ROOT] }))); }
  catch { console.error('Playwright is not installed (npm install in the project root).'); process.exit(2); }
  fs.mkdirSync(OUT, { recursive: true });
  const report = { url: opt.url, steps: [], consoleErrors: [], pageErrors: [], failedRequests: [], screenshots: [], samples: null, eval: undefined };
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: opt.width, height: opt.height }, colorScheme: opt.dark ? 'dark' : 'light', reducedMotion: 'no-preference' });
    page.on('console', (m) => { if (m.type() === 'error') report.consoleErrors.push(m.text().slice(0, 500)); });
    page.on('pageerror', (e) => report.pageErrors.push(String(e.message).slice(0, 500)));
    page.on('requestfailed', (r) => report.failedRequests.push(`${r.method()} ${r.url()} ${r.failure()?.errorText ?? ''}`));
    const shot = async (name) => { const f = path.join(OUT, `${String(report.screenshots.length).padStart(2, '0')}-${name.replace(/[^\w-]+/g, '_')}.png`); await page.screenshot({ path: f }); report.screenshots.push(f); };

    const res = await page.goto(opt.url, { waitUntil: 'networkidle', timeout: 30000 });
    report.steps.push(`opened ${opt.url} -> HTTP ${res?.status()}`);
    report.title = await page.title();
    await shot('loaded');

    for (let i = 0; i < opt.click.length; i++) {
      const text = opt.click[i];
      const target = page.locator('button, a, [role=tab], [role=button]').filter({ hasText: text }).first();
      if (!(await target.count())) { report.steps.push(`NOT FOUND: nothing clickable contains "${text}"`); continue; }
      const last = i === opt.click.length - 1;
      if (last && opt.sample) {
        // Freeze every animation the moment it starts, so it can be measured frame by frame.
        await page.evaluate(() => { window.__freeze = new MutationObserver(() => document.getAnimations().forEach((a) => a.pause())); window.__freeze.observe(document.body, { subtree: true, childList: true, attributes: true }); });
      }
      await target.click();
      report.steps.push(`clicked "${text}"`);
      if (!last || !opt.sample) { await page.waitForTimeout(900); await shot(`after-${text}`); }
    }

    if (opt.sample) {
      await page.waitForTimeout(50);
      report.samples = await page.evaluate(async ({ sel, frames }) => {
        const el = document.querySelector(sel);
        if (!el) return { error: `No element matches ${sel}` };
        const anims = el.getAnimations({ subtree: false });
        anims.forEach((a) => a.pause());
        const info = anims.map((a) => ({ name: a.animationName || a.transitionProperty || 'animation', duration: a.effect?.getTiming().duration, delay: a.effect?.getTiming().delay, easing: a.effect?.getTiming().easing }));
        const cs = () => { const s = getComputedStyle(el); return { transform: s.transform, opacity: s.opacity, visibility: s.visibility }; };
        if (!anims.length) return { animations: [], note: 'No animation or transition is running on this element right after the click.', final: cs() };
        const out = [];
        for (const t of frames) { anims.forEach((a) => { a.currentTime = t; }); out.push({ ms: t, ...cs() }); }
        anims.forEach((a) => { try { a.finish(); } catch { /* infinite */ } });
        return { animations: info, frames: out, final: cs() };
      }, { sel: opt.sample, frames: opt.frames });
      // Screenshots of the frozen frames.
      for (const t of opt.frames) {
        await page.evaluate(({ sel, t }) => { const el = document.querySelector(sel); el?.getAnimations().forEach((a) => { a.pause(); a.currentTime = t; }); }, { sel: opt.sample, t });
        await shot(`frame-${t}ms`);
      }
      await page.evaluate(() => { window.__freeze?.disconnect(); document.getAnimations().forEach((a) => { try { a.finish(); } catch { /* infinite (spinners): leave running */ } }); });
      await shot('final');
    }

    if (opt.eval) { try { report.eval = await page.evaluate(opt.eval); } catch (e) { report.eval = `eval error: ${e.message}`; } }
  } finally {
    await browser.close();
  }
  report.outputDir = OUT;
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.pageErrors.length ? 1 : 0);
})().catch((e) => { console.error(e.stack || String(e)); process.exit(2); });
