import fs from 'node:fs';
import path from 'node:path';

// .env is the single source of truth for keys saved on the Settings page, so a value saved there and one typed by hand
// behave alike. Read on every call: a change applies without a restart.

const ENV_FILE = path.resolve(__dirname, '..', '.env');

export function readEnvFile(): string {
  try { return fs.readFileSync(ENV_FILE, 'utf8'); } catch { return ''; }
}

export function writeEnvFile(content: string) {
  fs.writeFileSync(ENV_FILE, content);
}

export function envValue(name: string): string {
  const m = readEnvFile().match(new RegExp(`^${name}=(.*)$`, 'm'));
  const v = (m?.[1] ?? process.env[name] ?? '').trim();
  return v.replace(/^(['"])(.*)\1$/, '$2');
}

export function setEnv(content: string, name: string, value: string): string {
  const line = `${name}=${value}`;
  const re = new RegExp(`^${name}=.*$`, 'm');
  if (re.test(content)) return content.replace(re, () => line);
  return content + (content && !content.endsWith('\n') ? '\n' : '') + line + '\n';
}
