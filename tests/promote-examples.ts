/**
 * Learning loop: question-bank rows a reviewer marked correct become verified examples (config/examples.json).
 * Similar future questions then follow those plans — the bot improves without code changes.
 *
 *   npx tsx tests/promote-examples.ts data/question-bank/bank-<date>.csv            # add rows marked PASS
 *   npx tsx tests/promote-examples.ts data/question-bank/bank-<date>.csv --dry-run  # only show what would be added
 *
 * A row is promoted when its "manual verdict" is PASS / OK / correct / yes and it has a valid "bot plan (JSON)".
 * Rows whose plan was wrong: fix the JSON in the "bot plan (JSON)" cell, mark PASS, and promote — the corrected
 * plan is what gets learned.
 */
import { readFileSync } from 'node:fs';
import { ExampleStore, type Example } from '../src/semantic/examples.js';
import { PlanSchema } from '../src/semantic/spec.js';

const [file, ...flags] = process.argv.slice(2);
if (!file) { console.error('Usage: npx tsx tests/promote-examples.ts <bank.csv> [--dry-run]'); process.exit(1); }

/** Minimal CSV parser (quoted fields, "" escapes, the ⏎ newline marker written by the question bank). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (q) { if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; continue; }
    if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.map((r) => r.map((c) => c.replace(/ ⏎ /g, '\n')));
}

const rows = parseCsv(readFileSync(file, 'utf8').replace(/^﻿/, ''));
const header = rows[0] ?? [];
const col = (name: string): number => header.findIndex((h) => h.trim().toLowerCase() === name);
const iq = col('question'); const iv = col('manual verdict'); const ip = col('bot plan (json)');
if (iq < 0 || iv < 0 || ip < 0) { console.error('CSV needs "question", "manual verdict" and "bot plan (JSON)" columns (re-run tests/question-bank.ts to get them).'); process.exit(1); }

const promote: Example[] = []; const skipped: string[] = [];
for (const r of rows.slice(1)) {
  const verdict = (r[iv] ?? '').trim().toLowerCase();
  if (!['pass', 'ok', 'correct', 'yes', 'y'].includes(verdict)) continue;
  const q = (r[iq] ?? '').trim();
  try {
    const p = PlanSchema.safeParse(JSON.parse(r[ip] ?? ''));
    if (p.success && q) promote.push({ q, plan: p.data }); else skipped.push(`${q} (plan does not match the schema)`);
  } catch { skipped.push(`${q} (no valid plan JSON)`); }
}
console.log(`${promote.length} row(s) marked correct with a valid plan${skipped.length ? `, ${skipped.length} skipped:\n  - ${skipped.join('\n  - ')}` : ''}`);
if (flags.includes('--dry-run')) { promote.forEach((e) => console.log(`  would add: ${e.q}`)); process.exit(0); }
const added = new ExampleStore().add(promote);
console.log(`config/examples.json: ${added} new, ${promote.length - added} updated.`);
