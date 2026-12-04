import { understandQuestion, ask } from './src/ask.ts';
import { connectDb, closeDb } from './src/db.ts';
import { Refs } from './src/refs.ts';
import { compactForm } from './src/understand/form.ts';
process.env.NO_QUERY_LOG = '1';
const db = await connectDb(); const refs = new Refs(db);
const ctx = { db, refs, docs: () => [] };
const qs = ['how many tasks are currently in qa', 'list me the tasks which are in qa running currently', 'which are those 3 tasks', 'how many qa has been submited', 'how many domains are currently in delay which have been assign to qa'];
let previous: any;
for (const q of qs) {
  const t = Date.now();
  const r = await ask(ctx as any, q, { previous });
  console.log(`\n## ${q}  (${((Date.now()-t)/1000).toFixed(0)}s, calls=${r.attempts})`);
  console.log('READING', JSON.stringify(r.reading));
  console.log('FORM', JSON.stringify(r.form && compactForm(r.form)));
  if (r.fixes.length) console.log('FIXES', r.fixes);
  if (r.problems.length) console.log('PROBLEMS', r.problems);
  console.log('ANSWER', r.answer.text.split('\n').slice(0, 6).join(' | '));
  if (r.form?.intent === 'metric') previous = { question: q, form: r.form };
}
await closeDb();
