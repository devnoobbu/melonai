import { DragEvent, FormEvent, useEffect, useRef, useState } from 'react';
import { api, TestDataItem } from './api';
import { projectKey } from './project';
import { ACCEPT, size } from './Knowledge';
import { usable } from './AiIntegration';
import { confirmDialog } from './Dialog';
import { ai, Engine, ServiceDown, startServiceFromQa } from './terminal/client';

/**
 * 🚀 Start testing: one form for someone who does not know what to type in the Melon Chat. It stores nothing itself:
 * documents go to Project → Knowledge, the website and login to Project → Test data, and a new Melon Chat starts with
 * the whole job. Meant for a new project: one that is already being tested (GET /api/start-testing) is asked to confirm
 * first, and another website is added next to the saved one, never over it.
 */
export default function StartTesting({ onClose, onStarted }: { onClose: () => void; onStarted: () => void }) {
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [notes, setNotes] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [drag, setDrag] = useState(false);
  const [step, setStep] = useState<string | null>(null); // what is happening now; null = waiting for the user
  const [err, setErr] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const uploaded = useRef(new Map<File, string>()); // a second try does not upload the same file again
  const busy = step !== null;

  useEffect(() => {
    dialog.current?.showModal();
    // Already typed in Test data: start from that.
    api.testData().then(({ items }) => {
      setUrl((v) => v || (items.find((d) => d.env === 'BASE_URL')?.value ?? ''));
      setUsername((v) => v || (items.find((d) => d.env === 'TEST_USERNAME')?.value ?? ''));
      setPassword((v) => v || (items.find((d) => d.secret_env === 'TEST_PASSWORD')?.secret ?? ''));
    }).catch(() => {});
  }, []);

  const addFiles = (list: FileList | null) => {
    const add = [...(list ?? [])];
    setFiles((cur) => [...cur, ...add.filter((f) => !cur.some((c) => c.name === f.name && c.size === f.size))]);
  };
  const onDrop = (e: DragEvent) => { e.preventDefault(); setDrag(false); if (!busy) addFiles(e.dataTransfer.files); };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      setStep('Checking the project…');
      const [{ available: fresh }, { items }] = await Promise.all([api.startTesting(), api.testData()]);
      const site = url.trim();
      const n = fresh ? '' : siteSuffix(items, site);
      if (!fresh && !(await confirmDialog(alreadyTesting(items, site, n)))) return setStep(null);
      setStep('Checking Melon AI…');
      const engine = await readyEngine();
      for (const f of files) {
        if (uploaded.current.has(f)) continue;
        setStep(`Uploading ${f.name}…`);
        try { uploaded.current.set(f, (await api.uploadKnowledge(f)).name); } catch (x) { throw new Error(`${f.name}: ${(x as Error).message}`); }
      }
      setStep('Saving the website and login…');
      await saveTestData(items, n, site, username.trim(), password);
      setStep('Starting Melon AI…');
      const chat = await ai.create({ engine });
      try {
        await ai.patch(chat.id, { title: 'Start testing' });
        await ai.send(chat.id, startPrompt(files.map((f) => uploaded.current.get(f)!), notes.trim(), !!username.trim(), n, fresh));
      } catch (x) { ai.remove(chat.id).catch(() => {}); throw x; }
      // The chat is running: a failure from here on must not offer to start a second one.
      await api.startTestingUsed().catch(() => {});
      try { localStorage.setItem(projectKey('ai.active'), JSON.stringify(chat.id)); } catch { /* storage unavailable: it is first in the chat list */ }
      onStarted();
    } catch (x) { setErr((x as Error).message); setStep(null); }
  };

  return (
    <dialog ref={dialog} className="ask start-testing" aria-labelledby="start-testing-title" onCancel={(e) => { e.preventDefault(); if (!busy) onClose(); }}>
      <form onSubmit={submit}>
        <h2 id="start-testing-title">🚀 Start testing</h2>
        <p className="ask-message">Tell Melon AI what to test. It reads your documents, explores the website, writes the test cases, automates them and runs them.</p>
        <label>
          <div className="field-label">Website URL *</div>
          <input type="url" required autoFocus pattern="[Hh][Tt][Tt][Pp][Ss]?://.+" title="A web address that starts with http:// or https://" placeholder="https://uat.example.com" value={url} onChange={(e) => setUrl(e.target.value)} disabled={busy} />
        </label>
        <div className="start-login">
          <label>
            <div className="field-label">Username</div>
            <input autoComplete="off" required={!!password} placeholder="qa.user@example.com" value={username} onChange={(e) => setUsername(e.target.value)} disabled={busy} />
          </label>
          <label>
            <div className="field-label">Password</div>
            <input type="password" autoComplete="new-password" required={!!username.trim()} value={password} onChange={(e) => setPassword(e.target.value)} disabled={busy} />
          </label>
        </div>
        <p className="muted small">Use a test account. Leave both empty when the website has no login.</p>
        <label>
          <div className="field-label">Notes / remarks (optional)</div>
          <textarea rows={3} placeholder="e.g. Focus on the checkout and the order history. Skip the admin pages." value={notes} onChange={(e) => setNotes(e.target.value)} disabled={busy} />
        </label>
        <div>
          <div className="field-label">Project knowledge (optional)</div>
          <input ref={picker} type="file" multiple accept={ACCEPT} hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
          <button type="button" className={`kn-drop${drag ? ' over' : ''}`} disabled={busy} onClick={() => picker.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={onDrop}>
            <span aria-hidden>⬆</span>
            <span><b>Drop files or click to upload</b><span className="muted small">BRD, specs, user stories, screenshots · up to 50 MB each</span></span>
          </button>
          {files.map((f) => (
            <div key={f.name + f.size} className="start-file small">
              <span>{f.name} <span className="muted">· {size(f.size)}</span></span>
              <button type="button" className="icon" aria-label={`Remove ${f.name}`} disabled={busy || uploaded.current.has(f)} onClick={() => setFiles((l) => l.filter((x) => x !== f))}>✕</button>
            </div>
          ))}
        </div>
        {err && <div className="error-bar small" role="alert">{err}</div>}
        <div className="ask-actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn primary" disabled={busy}>{step ?? '🚀 Start testing'}</button>
        </div>
      </form>
    </dialog>
  );
}

/** The AI to use: the default one, or the other when only that one is logged in. Starts the chat service when it is off. */
async function readyEngine(): Promise<Engine> {
  const check = () => Promise.all([ai.setup(), ai.codexSetup()]);
  const [claude, codex] = await check().catch(async (e) => {
    if (!(e instanceof ServiceDown)) throw e;
    const { message } = await startServiceFromQa();
    return check().catch(() => { throw new Error(message); });
  });
  const ready: Record<Engine, boolean> = { claude: usable(claude.cli), codex: usable(codex.cli) };
  const pick = claude.config.defaultEngine;
  if (ready[pick]) return pick;
  if (ready.claude) return 'claude';
  if (ready.codex) return 'codex';
  throw new Error('Melon AI is not connected yet. Log in to Claude Code or Codex in AI Integration (left menu), then try again.');
}

/** Which website of the project this is: '' for BASE_URL, '_2' for BASE_URL_2... An address not saved yet gets the next free one. */
function siteSuffix(items: TestDataItem[], url: string) {
  const norm = (u: string) => { try { return new URL(u).href.replace(/\/$/, ''); } catch { return u; } };
  const saved = items.find((d) => /^BASE_URL(_\d+)?$/.test(d.env) && norm(d.value) === norm(url));
  if (saved) return saved.env.slice('BASE_URL'.length);
  const free = (n: string) => !items.some((d) => [`BASE_URL${n}`, `TEST_USERNAME${n}`].includes(d.env) || d.secret_env === `TEST_PASSWORD${n}`);
  if (!items.some((d) => d.env === 'BASE_URL' && d.value)) return '';
  let i = 2;
  while (!free(`_${i}`)) i++;
  return `_${i}`;
}

/** The question before starting in a project that is already being tested. */
function alreadyTesting(items: TestDataItem[], url: string, n: string) {
  const current = items.find((d) => d.env === 'BASE_URL')?.value;
  const other = !!n && !items.some((d) => d.env === `BASE_URL${n}`);
  return {
    title: other ? 'Add another website to this project?' : 'This project is already being tested',
    message: other
      ? `This project already tests ${current}. Start testing works best in a new project: test cases of two different systems would get mixed up here.\n\nIs ${url} part of the same system? Continue. It is added to Test data, and the current website and its login stay as they are.\n\nIs it a different system? Cancel, then create a new project for it.`
      : `Start testing works best in a new project. If you continue, Melon AI explores ${url} again and adds the test cases that are missing. The login you typed replaces the saved one for this website.`,
    confirmLabel: other ? 'Same system, continue' : 'Continue',
  };
}

/**
 * Puts the website and login in the items the automation reads (BASE_URL, TEST_USERNAME / TEST_PASSWORD; with the
 * suffix `n` for another website of the project).
 */
async function saveTestData(items: TestDataItem[], n: string, url: string, username: string, password: string) {
  const site = items.find((d) => d.env === `BASE_URL${n}`);
  if (site) await api.updateTestData(site.id, { value: url });
  else await api.createTestData({ category: 'Environments', label: `App${n.replace('_', ' ')}`, value: url, secret: '', env: `BASE_URL${n}`, secret_env: '', notes: '' });
  const user = items.find((d) => d.env === `TEST_USERNAME${n}`);
  const pass = items.find((d) => d.secret_env === `TEST_PASSWORD${n}`);
  if (pass && pass.id !== user?.id) await api.updateTestData(pass.id, { secret: password }); // kept in an item of its own
  const login = pass && pass.id !== user?.id ? { value: username } : { value: username, secret: password, secret_env: `TEST_PASSWORD${n}` };
  if (user) await api.updateTestData(user.id, login);
  else if (username) await api.createTestData({ category: 'Accounts', label: `Test account${n.replace('_', ' ')}`, secret: '', secret_env: '', notes: '', ...login, env: `TEST_USERNAME${n}` });
}

/** The first message of the chat. The password is never in it: the AI reads the login from the Test data tab. */
function startPrompt(docs: string[], notes: string, login: boolean, n: string, fresh: boolean) {
  return `Start testing this ${fresh ? 'project from scratch' : 'website'}: discover the website, write the test cases, automate them and run them.
${fresh ? '' : '\nThis project is already being tested: look at its test cases and specs first, add only what is missing, and do not change or delete the existing ones.\n'}
The website is BASE_URL${n} in Test data. ${n ? `It is another address of the same system: its specs open process.env.BASE_URL${n}, because the configured baseURL is the first website. ` : ''}${login ? `Sign in with the account there (TEST_USERNAME${n} / TEST_PASSWORD${n}).` : 'No login was given: test what is reachable without signing in.'}
${notes ? `\nMy notes:\n${notes}\n` : ''}
Steps:
1. ${docs.length ? `Read these Project knowledge documents completely first, they say what the system must do: ${docs.map((d) => `"${d}"`).join(', ')}.` : `There are no documents: ${notes ? 'use my notes and what you discover on the website' : 'work out what to test from the website itself'}.`}
2. Explore the website in a real browser (Playwright): ${login ? 'sign in, then go' : 'go'} through the menus, pages, forms, lists and messages.
3. Tell me in a short list which modules you found and what you will cover.
4. Create the test cases in the dashboard${docs.length ? ', based on the documents' : ''}: the normal flows, wrong input and edge cases of each module, the most important first.
5. Automate them in this project's tests/ (one test per case, title starting with its ID) and check each spec.
6. Run the ${fresh ? '' : 'new '}automated cases once through the QA API (POST /api/runs with their ids), so the results show in the dashboard.
7. Finish with a summary: what is covered, passed, failed and blocked, the bugs you found, and what you could not test and why.

You have my OK to create the test cases and do that one run without showing me drafts first. Tell me your progress after each step. Ask me only when you cannot continue.${docs.length ? ' Where the website does not do what the documents say, report a bug; do not change the expected result.' : ''}
Be careful with the website: only change or delete records you created yourself, and do not make real payments, message real people or change accounts and settings.`;
}
