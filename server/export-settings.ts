import { db } from './db';

// How the exported results workbook presents who ran the cases. Stored as one JSON value in the meta table.
export interface ExportSettings {
  executedBy: string;          // "Executed By" column; empty = "Automated (Playwright)" when the footprint is on, else blank
  automationFootprint: boolean; // add run numbers, "Blocked:" prefixes and the case's own notes to Notes/Comments
  rtmRemarks: boolean;          // RTM: fill the QA Remarks column (pass counts, failed / blocked cases); off = left empty
}

const KEY = 'export_settings';
const DEFAULTS: ExportSettings = { executedBy: '', automationFootprint: false, rtmRemarks: true };

export function exportSettings(): ExportSettings {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(KEY) as { value: string } | undefined;
  try { return { ...DEFAULTS, ...(row ? JSON.parse(row.value) : {}) }; } catch { return { ...DEFAULTS }; }
}

export function saveExportSettings(patch: Partial<ExportSettings>): ExportSettings {
  const next = { ...exportSettings() };
  if (patch.executedBy !== undefined) next.executedBy = String(patch.executedBy).trim().slice(0, 100);
  if (patch.automationFootprint !== undefined) next.automationFootprint = !!patch.automationFootprint;
  if (patch.rtmRemarks !== undefined) next.rtmRemarks = !!patch.rtmRemarks;
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(KEY, JSON.stringify(next));
  return next;
}
