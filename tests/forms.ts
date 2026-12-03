/**
 * Understanding accuracy: the model fills the form for every case question, and each field is compared with the
 * case's expected form. Reports accuracy per field (intent, metric, filters, group-by, list, period) so a drop shows
 * exactly which part of understanding got worse. Needs Ollama and MongoDB (for the hints).
 *
 *   npx tsx tests/forms.ts            all cases
 *   npx tsx tests/forms.ts tms core   cases whose id or question contains one of these words
 */
import 'dotenv/config';
import { mkdirSync, appendFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { closeDb, connectDb } from '../src/db.js';
import { Refs } from '../src/refs.js';
import { compactForm, FormSchema, type Form } from '../src/understand/form.js';
import { findHints } from '../src/understand/hints.js';
import { verifyForm } from '../src/understand/verify.js';
import { understand } from '../src/understand/understand.js';
import { loadCaseFiles } from './cases.js';
import { FORM_FIELDS as FIELDS, wrongFields } from './form-compare.js';

const filter = process.argv.slice(2).map((a) => a.toLowerCase());
const cases = loadCaseFiles().filter((c) => c.form && (!filter.length || filter.some((f) => `${c.id} ${c.q}`.toLowerCase().includes(f))));
const db = await connectDb();
const refs = new Refs(db);
const cfg = loadConfig();
mkdirSync('logs/forms', { recursive: true });
const out = `logs/forms/${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.txt`;
const say = (s: string): void => { console.log(s); appendFileSync(out, `${s}\n`, 'utf8'); };
say(`model ${cfg.chatModel}, ${cases.length} cases`);

interface Stats { total: number; allRight: number; right: Record<string, number> }
const newStats = (): Stats => ({ total: 0, allRight: 0, right: Object.fromEntries(FIELDS.map(([k]) => [k, 0])) });
const tuned = newStats();
const heldout = newStats();

for (const c of cases) {
  const bucket = c.file === 'heldout.json' ? heldout : tuned;
  bucket.total++;
  const want = FormSchema.parse(c.form);
  let got: Form;
  let raw: Form;
  try {
    const hints = await findHints(c.q, refs);
    raw = await understand(cfg, { question: c.q, hints });
    const v = verifyForm(raw, c.q, hints);
    if (v.problem) {
      raw = await understand(cfg, { question: c.q, hints, repair: { form: v.form, problem: v.problem } });
      got = verifyForm(raw, c.q, hints).form;
    } else {
      got = v.form;
    }
  } catch (e) {
    say(`ERR   ${c.id.padEnd(12)} ${c.q}\n      ${e instanceof Error ? e.message : String(e)}`);
    continue;
  }
  const wrong = wrongFields(want, got);
  for (const [k] of FIELDS) if (!wrong.includes(k)) bucket.right[k] = (bucket.right[k] ?? 0) + 1;
  if (!wrong.length) bucket.allRight++;
  say(`${wrong.length ? 'MISS' : 'OK  '}  ${c.id.padEnd(12)} ${c.q.slice(0, 70)}${wrong.length ? `\n      wrong: ${wrong.join(', ')}\n      want ${JSON.stringify(compactForm(want))}\n      got  ${JSON.stringify(compactForm(got))}
      raw  ${JSON.stringify(compactForm(raw))}` : ''}`);
}
await closeDb();
const pct = (n: number, d: number): string => `${Math.round((n / Math.max(d, 1)) * 100)}%`;
const report = (label: string, s: Stats): void => {
  if (!s.total) return;
  say(`\n[${label}] fully right: ${s.allRight}/${s.total} (${pct(s.allRight, s.total)})`);
  for (const [k] of FIELDS) say(`  ${k.padEnd(8)} ${pct(s.right[k] ?? 0, s.total)}`);
};
report('tuned', tuned);
report('heldout', heldout);
say(`report: ${out}`);
