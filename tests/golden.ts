/**
 * End to end: every case question goes through the whole bot (hints -> model fills the form -> checks -> MongoDB
 * -> answer) and the answer is checked against the case's plain-MongoDB expectation. Needs Ollama and MongoDB.
 * Compare with tests/answers.ts (same cases, no model): a case that passes there but fails here is an
 * understanding mistake, not a metric bug. Reports go to logs/golden/.
 *
 *   npx tsx tests/golden.ts            all cases
 *   npx tsx tests/golden.ts tms qa12   cases whose id or question contains one of these words
 */
import 'dotenv/config';
import { appendFileSync, mkdirSync } from 'node:fs';
import { ask, type Context } from '../src/ask.js';
import { loadConfig } from '../src/config.js';
import { closeDb, connectDb } from '../src/db.js';
import { loadIndex } from '../src/rag/store.js';
import { Refs } from '../src/refs.js';
import { compactForm } from '../src/understand/form.js';
import { CaseEvaluator, loadCaseFiles, SPLITS, type Split } from './cases.js';

process.env['NO_QUERY_LOG'] = '1';
const filter = process.argv.slice(2).map((a) => a.toLowerCase());
const cases = loadCaseFiles().filter((c) => c.expect && c.status !== 'awaiting-expectation' && (!filter.length || filter.some((f) => `${c.id} ${c.q}`.toLowerCase().includes(f))));

const db = await connectDb();
const refs = new Refs(db);
const docs = loadIndex()?.docs ?? [];
const ctx: Context = { db, refs, docs: () => docs };
const evaluator = new CaseEvaluator(db, refs);
mkdirSync('logs/golden', { recursive: true });
const out = `logs/golden/${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}${filter.length ? `_${filter.join('-')}` : ''}.txt`;
const say = (s: string): void => { console.log(s); appendFileSync(out, `${s}\n`, 'utf8'); };
say(`model ${loadConfig().chatModel}, ${cases.length} cases`);

const buckets = Object.fromEntries(SPLITS.map((s) => [s, { pass: 0, total: 0 }])) as Record<Split, { pass: number; total: number }>;
let seconds = 0;
const failed: string[] = [];
for (const c of cases) {
  const bucket = buckets[c.split];
  bucket.total++;
  let text: string;
  let form = '';
  try {
    const r = await ask(ctx, c.q);
    text = r.answer.text;
    seconds += r.seconds;
    form = r.form ? JSON.stringify(compactForm(r.form)) : '';
  } catch (e) {
    text = `ERROR ${e instanceof Error ? e.message : String(e)}`;
  }
  const v = await evaluator.check(c.expect as NonNullable<typeof c.expect>, text);
  if (v.ok) bucket.pass++; else failed.push(c.id);
  say(`${v.ok ? 'PASS' : 'FAIL'}  ${c.id.padEnd(12)} ${c.q.slice(0, 70)}${v.ok ? '' : `\n      ${v.detail}\n      form: ${form}\n      answer: ${text.replace(/\n+/g, ' ⏎ ').slice(0, 300)}`}`);
}
await closeDb();
const pct = (n: number, d: number): string => `${Math.round((n / Math.max(d, 1)) * 100)}%`;
const totalPass = SPLITS.reduce((n, s) => n + buckets[s].pass, 0);
say('');
for (const s of SPLITS) if (buckets[s].total) say(`[${s}] ${buckets[s].pass}/${buckets[s].total} passed (${pct(buckets[s].pass, buckets[s].total)})`);
say(`total: ${totalPass}/${cases.length} passed (${pct(totalPass, cases.length)}), ${(seconds / Math.max(cases.length, 1)).toFixed(1)}s per question${failed.length ? `\nfailed: ${failed.join(', ')}` : ''}`);
say(`report: ${out}`);
process.exit(failed.length ? 1 : 0);
