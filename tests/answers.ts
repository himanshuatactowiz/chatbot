/**
 * The semantic layer without the model: every case's expected form is answered directly (checks -> pipeline ->
 * MongoDB -> answer text) and the answer is checked against the case's plain-MongoDB expectation. A failure here is
 * a metric, check or rendering bug, never a model mistake. Needs MongoDB only.
 *
 *   npx tsx tests/answers.ts            all cases
 *   npx tsx tests/answers.ts tms qa12   cases whose id or question contains one of these words
 */
import 'dotenv/config';
import { answerForm, userErrorAnswer, type Context } from '../src/ask.js';
import { closeDb, connectDb } from '../src/db.js';
import { Refs } from '../src/refs.js';
import { FormSchema } from '../src/understand/form.js';
import { findHints } from '../src/understand/hints.js';
import { CaseEvaluator, loadCaseFiles } from './cases.js';

process.env['NO_QUERY_LOG'] = '1';
const filter = process.argv.slice(2).map((a) => a.toLowerCase());
const cases = loadCaseFiles().filter((c) => c.form && c.expect && c.status !== 'awaiting-expectation' && (!filter.length || filter.some((f) => `${c.id} ${c.q}`.toLowerCase().includes(f))));

const db = await connectDb();
const refs = new Refs(db);
const ctx: Context = { db, refs, docs: () => [] };
const evaluator = new CaseEvaluator(db, refs);
let pass = 0;
const failed: string[] = [];
for (const c of cases) {
  const form = FormSchema.parse(c.form);
  let text: string;
  try {
    text = (await answerForm(ctx, form, c.q, { hints: await findHints(c.q, refs) })).answer.text;
  } catch (e) {
    const a = userErrorAnswer(e);
    if (!a) { text = `ERROR ${e instanceof Error ? e.message : String(e)}`; } else text = a.text;
  }
  const v = await evaluator.check(c.expect as NonNullable<typeof c.expect>, text);
  if (v.ok) pass++; else failed.push(c.id);
  console.log(`${v.ok ? 'PASS' : 'FAIL'}  ${c.id.padEnd(12)} ${c.q.slice(0, 70)}${v.ok ? '' : `\n      ${v.detail}\n      answer: ${text.replace(/\n+/g, ' ⏎ ').slice(0, 400)}`}`);
}
await closeDb();
console.log(`\n${pass}/${cases.length} passed${failed.length ? `; failed: ${failed.join(', ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
