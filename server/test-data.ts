import { db, onOpen, currentProject } from './db';
import { legacyProjectEnv } from './projects';

// Test data the tester keeps on hand: accounts, environments, input formats, sample values. It is the single place for a
// project's test settings: an item with an automation variable (`env`, and `secret_env` for its password) is handed to
// Playwright as that environment variable (e.g. BASE_URL, TEST_USERNAME / TEST_PASSWORD). Nothing is kept in a .env.
// Values and passwords are stored and shown as typed (no encryption): the tester decides what to keep here.
onOpen(() => {
  db.exec(`CREATE TABLE IF NOT EXISTS test_data (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL, label TEXT NOT NULL, value TEXT NOT NULL DEFAULT '', secret TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
  )`);
  for (const col of ['env', 'secret_env']) {
    try { db.exec(`ALTER TABLE test_data ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`); } catch { /* already there */ }
  }
});

export const CATEGORIES = ['Accounts', 'Environments', 'Input formats', 'Sample values', 'Other'] as const;
const VAR = /^[A-Z_][A-Z0-9_]*$/;

export class TestDataError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

type Row = { id: number; category: string; label: string; value: string; secret: string; env: string; secret_env: string; notes: string; updated_at: string };

export function listTestData() {
  return db.prepare('SELECT * FROM test_data ORDER BY category, label COLLATE NOCASE').all() as Row[];
}

/** The automation variables of this project (BASE_URL, TEST_USERNAME, TEST_PASSWORD...), for Playwright runs. */
export function automationEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of db.prepare("SELECT env, value, secret_env, secret FROM test_data WHERE env != '' OR secret_env != ''").all() as Row[]) {
    if (r.env) out[r.env] = r.value;
    if (r.secret_env) out[r.secret_env] = r.secret;
  }
  return out;
}

function clean(body: any, partial: boolean) {
  const out: Partial<Row> = {};
  for (const k of ['category', 'label', 'value', 'secret', 'env', 'secret_env', 'notes'] as const) {
    if (body?.[k] !== undefined) out[k] = String(body[k]).trim();
  }
  for (const k of ['env', 'secret_env'] as const) {
    if (out[k]) out[k] = out[k]!.toUpperCase();
    if (out[k] && !VAR.test(out[k]!)) throw new TestDataError(`"${out[k]}" is not a valid variable name (letters, digits and _)`);
  }
  if (out.category !== undefined && !(CATEGORIES as readonly string[]).includes(out.category)) throw new TestDataError(`Unknown category "${out.category}"`);
  if ((!partial || out.label !== undefined) && !out.label) throw new TestDataError('A name is required');
  if (!partial && !out.category) throw new TestDataError('A category is required');
  return out;
}

export function createTestData(body: unknown) {
  const d = clean(body, false);
  const r = db.prepare('INSERT INTO test_data (category, label, value, secret, env, secret_env, notes, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(d.category!, d.label!, d.value ?? '', d.secret ?? '', d.env ?? '', d.secret_env ?? '', d.notes ?? '', new Date().toISOString());
  return { id: Number(r.lastInsertRowid) };
}

/** Partial update: the fields sent are changed, the others kept. */
export function updateTestData(id: number, body: unknown) {
  const d = clean(body, true);
  const keys = Object.keys(d) as (keyof typeof d)[];
  if (!db.prepare('SELECT 1 FROM test_data WHERE id = ?').get(id)) throw new TestDataError('Not found', 404);
  if (keys.length) {
    db.prepare(`UPDATE test_data SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => d[k] as string), new Date().toISOString(), id);
  }
  return { ok: true };
}

export function deleteTestData(id: number) {
  if (!db.prepare('DELETE FROM test_data WHERE id = ?').run(id).changes) throw new TestDataError('Not found', 404);
  return { ok: true };
}

// Once per project: the automation's environment and account live here. A project made before this kept them in
// projects/<slug>/.env: those values are copied in (the file is no longer read and can be deleted).
function seed() {
  if (db.prepare("SELECT 1 FROM meta WHERE key = 'test_data_env'").get()) return;
  const old = legacyProjectEnv(currentProject());
  const now = new Date().toISOString();
  const put = (category: string, label: string, env: string, value: string, secretEnv: string, secret: string, notes: string) => {
    const row = db.prepare('SELECT id, notes FROM test_data WHERE category = ? AND label = ?').get(category, label) as { id: number; notes: string } | undefined;
    if (row) {
      db.prepare(`UPDATE test_data SET env = ?, secret_env = ?, value = CASE WHEN value = '' THEN ? ELSE value END,
        secret = CASE WHEN secret = '' THEN ? ELSE secret END, notes = ?, updated_at = ? WHERE id = ?`)
        .run(env, secretEnv, value, secret, row.notes.includes('.env') ? notes : row.notes, now, row.id);
    } else {
      db.prepare('INSERT INTO test_data (category, label, value, secret, env, secret_env, notes, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(category, label, value, secret, env, secretEnv, notes, now);
    }
  };
  put('Environments', 'App (Dev)', 'BASE_URL', old.BASE_URL ?? '', '', '', 'The application every automation run opens (BASE_URL).');
  put('Accounts', 'Admin', 'TEST_USERNAME', old.TEST_USERNAME ?? '', 'TEST_PASSWORD', old.TEST_PASSWORD ?? '', 'The account the automation signs in with (TEST_USERNAME / TEST_PASSWORD).');
  // Any other value the tester had added to the .env comes along as-is.
  const known = ['APP_NAME', 'APP_DESCRIPTION', 'HEADLESS', 'BASE_URL', 'TEST_USERNAME', 'TEST_PASSWORD'];
  for (const [k, v] of Object.entries(old)) if (v && !known.includes(k)) put('Other', k, k, v, '', '', 'Imported from the old .env.');
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('test_data_env', ?)").run(now);
}
onOpen(() => {
  seed();
});
