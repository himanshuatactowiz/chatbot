/**
 * Turns a QA sheet (copied from the spreadsheet as tab-separated text) into test cases in tests/cases.json.
 *
 *   npx tsx tests/import-qa-sheet.ts <sheet.tsv> [--date 2026-12-02]
 *
 * Expected columns (matched by header text, any order): "Question", "Bot Response", "Expected", "Status", "Remarks".
 * Cells copied from a spreadsheet may be quoted and span several lines; both are handled. Each new question becomes a
 * case with status "awaiting-expectation" and QA's expected value in `qaExpected`; a developer then writes `expect`
 * (plain Mongo, see tests/cases.ts) and sets status "active". Questions already in tests/cases.json are skipped.
 * Without a header row the columns are taken in the order above.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CASES_FILE, readCasesFile } from './cases.js';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const dateArg = args.includes('--date') ? args[args.indexOf('--date') + 1] : undefined;
if (!file) { console.error('usage: npx tsx tests/import-qa-sheet.ts <sheet.tsv> [--date YYYY-MM-DD]'); process.exit(1); }
const date = dateArg ?? new Date().toISOString().slice(0, 10);

/** Tab-separated rows; a cell starting with " may contain tabs, newlines and "" (escaped quote). */
export function parseTsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  const s = text.replace(/\r\n?/g, '\n');
  while (i < s.length) {
    const ch = s[i] as string;
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i += 2; continue; }
      if (ch === '"') { quoted = false; i++; continue; }
      cell += ch; i++; continue;
    }
    if (ch === '"' && cell === '') { quoted = true; i++; continue; }
    if (ch === '\t') { row.push(cell); cell = ''; i++; continue; }
    if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++; continue; }
    cell += ch; i++;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

const clean = (s: string | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim().replace(/^["“]+|["”]+$/g, '').trim();
const key = (q: string): string => q.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const rows = parseTsv(readFileSync(resolve(file), 'utf8'));
const header = rows[0]?.map((h) => h.toLowerCase()) ?? [];
const hasHeader = header.some((h) => h.includes('question'));
const col = (name: string, fallback: number): number => {
  const i = header.findIndex((h) => h.includes(name));
  return hasHeader && i >= 0 ? i : fallback;
};
const cQ = col('question', 0); const cBot = col('bot', 1); const cExp = col('expected', 2); const cStatus = col('status', 3); const cRemarks = col('remark', 5);

const all = readCasesFile();
const known = new Set(all.cases.map((c) => key(c.q)));
const group = `qa-${date}`;
all.sources[group] ??= `QA sheet ${date}`;
const prefix = `qa${date.slice(5, 7)}${date.slice(8, 10)}`;
let next = all.cases.filter((c) => c.group === group).length + 1;
let added = 0; let skipped = 0;

for (const r of rows.slice(hasHeader ? 1 : 0)) {
  const q = clean(r[cQ]);
  if (!q) continue;
  if (known.has(key(q))) { skipped++; continue; }
  known.add(key(q));
  const remarks = clean(r[cRemarks]);
  const qaStatus = clean(r[cStatus]);
  all.cases.push({
    id: `${prefix}-${String(next++).padStart(2, '0')}`,
    group,
    q,
    status: 'awaiting-expectation',
    ...(clean(r[cExp]) ? { qaExpected: clean(r[cExp]) } : {}),
    ...(clean(r[cBot]) ? { botAnswered: clean(r[cBot]) } : {}),
    ...(remarks || qaStatus ? { note: [qaStatus && `QA status: ${qaStatus}`, remarks].filter(Boolean).join('. ') } : {}),
  });
  added++;
}

writeFileSync(CASES_FILE, JSON.stringify(all, null, 2) + '\n', 'utf8');
console.log(`${added} case(s) added to ${CASES_FILE}${skipped ? `, ${skipped} already there` : ''}. Write "expect" for each and set status "active".`);
