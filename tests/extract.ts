/**
 * Grounding checks against the live DB (no chat model needed):
 *  - values are read from the user's words (statuses, categories, people, codes, dates)
 *  - simple questions are answered directly with the right numbers
 *  - drifted model calls are repaired
 *  - ambiguous input asks instead of guessing
 * Run: npx tsx tests/extract.ts
 */
import 'dotenv/config';
import { ClarifyError, QueryEngine, ToolInputError } from '../src/analytics/engine.js';
import { Extractor, parseDate } from '../src/analytics/extract.js';
import { groundArgs } from '../src/analytics/ground.js';
import { TOOL_BY_NAME } from '../src/analytics/tools.js';
import { closeDb, connectDb } from '../src/db/client.js';
import { live } from './live.js';

let failed = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };

// ---------- dates (fixed "today" = Tuesday 2026-12-01) ----------
const today = new Date('2026-12-01T10:00:00Z');
const dateCases: [string, string | undefined, string | undefined][] = [
  ['tasks created last month', '2026-11-01', '2026-12-01'],
  ['domains assigned this week', '2026-11-30', '2026-12-07'],
  ['tasks created in May', '2026-05-01', '2026-06-01'],
  ['tasks created in May 2025', '2025-05-01', '2025-06-01'],
  ['tasks in 2026-05', '2026-05-01', '2026-06-01'],
  ['domains completed in the last 7 days', '2026-11-24', '2026-12-02'],
  ['tasks since March', '2026-03-01', '2026-12-02'],
  ['tasks created today', '2026-12-01', '2026-12-02'],
  ['tasks created last year', '2025-01-01', '2026-01-01'],
  ['may I know how many tasks there are', undefined, undefined],
];
for (const [q, from, to] of dateCases) {
  const d = parseDate(q, today);
  check(`date "${q}" -> ${from ?? 'none'} … ${to ?? ''}`, d?.from === from && d?.toExclusive === to, JSON.stringify(d));
}
check('date kind "completed"', parseDate('domains completed last month', today)?.kind === 'completed');

const db = await connectDb();
const engine = new QueryEngine(db);
const ex = new Extractor(engine);
const run = (t: string, a: unknown) => TOOL_BY_NAME.get(t)!.execute(a, { engine, db });
const direct = async (c: string, q: object): Promise<number> => db.collection(c).countDocuments(await live(engine, c, q));

// ---------- hints read from the question (given to the model; never used to route) ----------
const hintCases: [string, string[]][] = [
  ['give me all the tasks who are under development', ['domains.status=under development']],
  ['how many web domains in India are submitted', ['domains.typeOfPlatform=web', 'domains.Region=India', 'domains.status=submitted']],
  ['how many R&D tasks are there', ['tasks.department=R&D']],
  ['how many QA records failed', ['qa.qaOutcome=failed']],
  ['how many domains are for both app and web', ['domains.typeOfPlatform=app and web']],
  ['which domains were submitted after a delay', ['domains.status=submitted']],
];
for (const [q, want] of hintCases) {
  const got = (await ex.extract(q, today)).mentions.map((m) => `${m.entity}.${m.field}=${m.text}`);
  check(`hints "${q}"`, want.every((w) => got.includes(w)), `got ${JSON.stringify(got)}`);
}
const people = await ex.extract('what does Krushil Gajjar work on', today);
check('person recognised', people.people.some((p) => p.names.includes('Krushil Gajjar')), JSON.stringify(people.people));
check('project code recognised', (await ex.extract('list all domains of rd 652', today)).codes.includes('RD-652'));

// ---------- repair of drifted model calls ----------
const g1 = await groundArgs('count', { entity: 'tasks', filters: [{ field: 'status', op: 'eq', value: 'in progress' }] }, await ex.extract('how many under development tasks are there', today), engine);
check('paraphrased status restored to user wording', JSON.stringify(g1.args['filters']) === JSON.stringify([{ field: 'status', op: 'eq', value: 'under development' }]), JSON.stringify(g1));
const g2 = await groundArgs('list_records', { entity: 'tasks', fields: ['projectCode', 'name'], filters: [] }, await ex.extract('now give me all the domains which are under development', today), engine);
check('entity follows the question (tasks -> domains) and dropped status is added', g2.args['entity'] === 'domains' && JSON.stringify(g2.args['filters']).includes('under development'), JSON.stringify(g2));
const g2b = await groundArgs('group_count', { entity: 'domains', groupBy: 'Region', filters: [] }, await ex.extract('on hold domains by region', today), engine);
check('group_count keeps its groupBy and gets the dropped status filter', g2b.args['groupBy'] === 'Region' && JSON.stringify(g2b.args['filters']).includes('on hold'), JSON.stringify(g2b));
const g3 = await groundArgs('count', { entity: 'tasks', filters: [{ field: 'createdAt', op: 'gte', value: '2026-10-01' }] }, await ex.extract('how many tasks were created last month', today), engine);
check('model date arithmetic replaced by parsed range', JSON.stringify(g3.args['filters']) === JSON.stringify([{ field: 'createdAt', op: 'gte', value: '2026-11-01' }, { field: 'createdAt', op: 'lt', value: '2026-12-01' }]), JSON.stringify(g3));
const g4 = await groundArgs('count', { entity: 'domains', filters: [{ field: 'projectCode', op: 'eq', value: 'RD-562' }] }, await ex.extract('how many domains does RD-652 have', today), engine);
check('wrong project code corrected', JSON.stringify(g4.args['filters']).includes('RD-652'), JSON.stringify(g4));
const g5 = await groundArgs('person_overview', { person: 'Krushal' }, await ex.extract('what does Krushil Gajjar work on', today), engine);
check('misspelled person replaced by the name in the question', g5.args['person'] === 'Krushil Gajjar', JSON.stringify(g5));
const g6 = await groundArgs('count', { entity: 'domains', filters: [{ field: 'status', op: 'eq', value: 'Terminated' }] }, await ex.extract('how many domains are terminated', today), engine);
check('correct call left unchanged', g6.notes.length === 0, JSON.stringify(g6));

// ---------- engine: no silent substitutes ----------
const p = await run('count', { entity: 'domains', filters: [{ field: 'status', value: 'pending' }] });
check('"pending" status is an exact 0, not ReviewPending', p['count'] === (await direct('domains', { status: 'pending' })) && String(p['filtersApplied']).includes('no records'), JSON.stringify(p));
try { await run('count', { entity: 'domains', filters: [{ field: 'status', value: 'late' }] }); check('"late" is not a status', false); }
catch (e) { check('"late" is not a status (points to overdue tool)', e instanceof ToolInputError && e.message.includes('delayed_or_overdue_domains'), String(e)); }

// a first name shared by several people -> ask which one
const users = await db.collection('users').find({}, { projection: { name: 1 } }).toArray();
const firstNames = new Map<string, string[]>();
for (const u of users) { const f = String(u['name'] ?? '').split(/\s+/)[0]?.toLowerCase(); if (f) firstNames.set(f, [...(firstNames.get(f) ?? []), String(u['name'])]); }
const shared = [...firstNames].find(([, v]) => v.length > 1);
if (shared) {
  try { await run('count', { entity: 'domains', filters: [{ field: 'developers', value: shared[0] }] }); check(`"${shared[0]}" (${shared[1].length} people) asks which one`, false); }
  catch (e) { check(`"${shared[0]}" (${shared[1].length} people) asks which one`, e instanceof ClarifyError && e.options.length === shared[1].length, String(e)); }
}

await closeDb();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exitCode = failed ? 1 : 0;
