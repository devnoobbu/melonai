import fs from 'node:fs';
import path from 'node:path';

import { projectRoot } from './db';

// A test case counts as automated when a spec has a test whose title starts with its ID,
// or (tests made in a loop with a `${id} ...` title) when its ID opens a row of the loop's table: ['TC-700', ...].
const LITERAL_TITLE = /\btest(?:\.\w+)?\(\s*['"`](TC-\d+)\b/g;
const TEMPLATE_TITLE = /\btest(?:\.\w+)?\(\s*`\$\{/;
const TABLE_ROW = /\[\s*['"`](TC-\d+)['"`]\s*,/g;

export function automatedIds(): Set<string> {
  const ids = new Set<string>();
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.spec\.ts$/.test(e.name)) {
        const src = fs.readFileSync(p, 'utf8');
        for (const m of src.matchAll(LITERAL_TITLE)) ids.add(m[1]);
        if (TEMPLATE_TITLE.test(src)) for (const m of src.matchAll(TABLE_ROW)) ids.add(m[1]);
      }
    }
  };
  const testsDir = path.join(projectRoot(), 'tests');
  if (fs.existsSync(testsDir)) walk(testsDir);
  return ids;
}
