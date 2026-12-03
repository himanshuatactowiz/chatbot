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
import { Refs, siteKey } from '../src/refs.js';
import { compactForm, FormSchema, type Form } from '../src/understand/form.js';
import { findHints } from '../src/understand/hints.js';
import { understand } from '../src/understand/understand.js';
import { loadCaseFiles } from './cases.js';

const loose = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const filters = (f: Form): string => f.filters.map((x) => `${x.field}=${loose(x.value)}`).sort().join(',');
const records = (f: Form): string => f.records.map((r) => `${r.kind}=${r.kind === 'domain' ? siteKey(r.key).slice(0, 25) : loose(r.key)}`).sort().join(',');
const period = (f: Form): string => `${f.period}|${f.from}|${f.to}|${f.dateField}`;

const FIELDS: [string, (want: Form, got: Form) => boolean][] = [
  ['intent', (w, g) => w.intent === g.intent],
  ['metric', (w, g) => w.intent !== 'metric' || w.metric === g.metric],
  ['filters', (w, g) => w.intent !== 'metric' || filters(w) === filters(g)],
  ['groupBy', (w, g) => w.intent !== 'metric' || w.groupBy === g.groupBy],
  ['show', (w, g) => w.intent !== 'metric' || Boolean(w.groupBy) || w.show === g.show],
  ['period', (w, g) => w.intent !== 'metric' || period(w) === period(g)],
  ['records', (w, g) => w.intent !== 'record' || records(w) === records(g)],
];

const filter = process.argv.slice(2).map((a) => a.toLowerCase());
const cases = loadCaseFiles().filter((c) => c.form && (!filter.length || filter.some((f) => `${c.id} ${c.q}`.toLowerCase().includes(f))));
const db = await connectDb();
const refs = new Refs(db);
const cfg = loadConfig();
mkdirSync('logs/forms', { recursive: true });
const out = `logs/forms/${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.txt`;
const say = (s: string): void => { console.log(s); appendFileSync(out, `${s}\n`, 'utf8'); };
say(`model ${cfg.chatModel}, ${cases.length} cases`);

const right: Record<string, number> = Object.fromEntries(FIELDS.map(([k]) => [k, 0]));
let allRight = 0;
for (const c of cases) {
  const want = FormSchema.parse(c.form);
  let got: Form;
  try {
    got = await understand(cfg, { question: c.q, hints: await findHints(c.q, refs) });
  } catch (e) {
    say(`ERR   ${c.id.padEnd(12)} ${c.q}\n      ${e instanceof Error ? e.message : String(e)}`);
    continue;
  }
  const wrong = FIELDS.filter(([, ok]) => !ok(want, got)).map(([k]) => k);
  for (const [k] of FIELDS) if (!wrong.includes(k)) right[k] = (right[k] ?? 0) + 1;
  if (!wrong.length) allRight++;
  say(`${wrong.length ? 'MISS' : 'OK  '}  ${c.id.padEnd(12)} ${c.q.slice(0, 70)}${wrong.length ? `\n      wrong: ${wrong.join(', ')}\n      want ${JSON.stringify(compactForm(want))}\n      got  ${JSON.stringify(compactForm(got))}` : ''}`);
}
await closeDb();
const pct = (n: number): string => `${Math.round((n / Math.max(cases.length, 1)) * 100)}%`;
say(`\nfully right: ${allRight}/${cases.length} (${pct(allRight)})`);
for (const [k] of FIELDS) say(`  ${k.padEnd(8)} ${pct(right[k] ?? 0)}`);
say(`report: ${out}`);
