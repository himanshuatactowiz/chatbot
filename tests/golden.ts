/**
 * Golden questions: real-style questions run through the WHOLE chain (rewrite -> extract -> route -> model ->
 * grounding -> tool -> answer) with the configured chat model, each checked against an answer computed directly
 * from Mongo. Run after every change to prompts, glossary, concepts, tools or the model:
 *
 *   npx tsx tests/golden.ts              # all cases (needs Ollama; ~10 s per question on CPU)
 *   npx tsx tests/golden.ts overdue qa   # only cases whose question contains one of these words
 *
 *   npx tsx tests/golden.ts qa1202       # one QA round from tests/cases (filter also matches case ids)
 *
 * Add every wrong answer you see (data/query-log.jsonl has them) as a new case here, or as data in
 * tests/cases/*.json (QA sheets: see tests/cases.ts; import a pasted sheet with tests/import-qa-sheet.ts).
 * Cases with status "awaiting-definition" run too but are reported separately and are not counted.
 */
import 'dotenv/config';
import type { Db } from 'mongodb';
import { appendFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryEngine } from '../src/analytics/engine.js';
import { closeDb, connectDb } from '../src/db/client.js';
import { ask, buildGraph } from '../src/graph/graph.js';
import { loadIndex } from '../src/index/store.js';
import { loadConfig } from '../src/config/loader.js';
import { CaseEvaluator, loadCaseFiles, REFUSAL, type FileCase } from './cases.js';
import { live } from './live.js';

process.env['NO_QUERY_LOG'] = '1'; // keep test questions out of the real query log

type Expect =
  | { number: (db: Db) => Promise<number> }      // the exact number must appear in the answer
  | { names: string[] }                          // all of these must appear (e.g. a clarification listing people)
  | { refuse: true };                            // must ask / say it can't, never state a made-up total

interface Case { q: string; expect: Expect }
/** A case kept as data in tests/cases/*.json, checked by CaseEvaluator. */
type DataCase = FileCase & { file: string };

const n = (coll: string, filter: object) => async (db: Db): Promise<number> => db.collection(coll).countDocuments(await live(engine, coll, filter));
// TMS dashboard cards (D:/work/ACT-TMS-Dashboard, taskController.getTaskPageStats / utils/response.js), plain Mongo.
const DEV = { status: 'Under-Development' };
const OPEN = { status: { $nin: ['submitted', 'Terminated'] } }; // chatbot term "open" (no dashboard card)
const d = (s: string): Date => new Date(`${s}T00:00:00Z`);
const now = new Date();
const CUR_DELAYED = { status: { $in: ['delayed', 'in-progress', 'Under-Development', 'Submitted For QA', 'ReviewPending', 'QA Pass', 'QA Fail', 'QA Doubt', 'QA Running', 'QA Pending', 'QA Reject'] }, $or: [{ status: 'delayed' }, { delayedCount: { $gte: 1 } }, { targetDate: { $lt: now } }] };
const monthStart = (offset: number): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
const taskId = async (db: Db, code: string): Promise<unknown> => (await db.collection('tasks').findOne({ projectCode: code }))?.['_id'];
const userId = async (db: Db, name: string): Promise<unknown> => (await db.collection('users').findOne({ name }))?.['_id'];

const CASES: Case[] = [
  // statuses (the original bug reports)
  { q: 'how many under development tasks are there', expect: { number: async (db) => (await db.collection('domains').distinct('taskId', await live(engine, 'domains', DEV))).length } },
  // tasks have no status: the answer gives domains AND distinct tasks; the distinct-task number must be there
  { q: 'give me all the tasks who are under development', expect: { number: async (db) => (await db.collection('domains').distinct('taskId', await live(engine, 'domains', DEV))).length } },
  { q: 'now give me all the domains which are under development', expect: { number: n('domains', DEV) } },
  { q: 'How many domains are Terminated?', expect: { number: n('domains', { status: 'Terminated' }) } },
  { q: 'count the websites that are on hold', expect: { number: n('domains', { status: 'On-Hold' }) } },
  { q: 'how many domains are in R&D status', expect: { number: n('domains', { status: 'in-R&D' }) } },
  { q: 'how many domains are waiting for review', expect: { number: n('domains', { status: 'ReviewPending' }) } },
  { q: 'how many domains have been delivered', expect: { number: n('domains', { status: 'submitted' }) } },
  // task fields
  { q: 'how many R&D tasks are there', expect: { number: n('tasks', { department: 'R&D' }) } },
  { q: 'how many operations projects do we have', expect: { number: n('tasks', { department: 'Operations' }) } },
  { q: 'how many POC tasks', expect: { number: n('tasks', { taskType: 'POC' }) } },
  { q: 'how many e-commerce projects are there', expect: { number: n('tasks', { industryType: 'E-Commerce' }) } },
  { q: 'how many tasks are completed', expect: { number: n('tasks', { completeDate: { $ne: null } }) } },
  { q: 'how many tasks are not completed yet', expect: { number: n('tasks', { completeDate: null }) } },
  // people
  { q: 'how many QA people are there', expect: { number: n('users', { role: 'QA' }) } },
  { q: 'how many active developers are there', expect: { number: n('users', { role: 'Developer', isActive: true }) } },
  { q: 'how many team leads do we have', expect: { number: n('users', { role: 'TL' }) } },
  { q: 'how many domains is Ajay Chauhan working on', expect: { number: async (db) => db.collection('domains').countDocuments(await live(engine, 'domains', { developers: await userId(db, 'Ajay Chauhan') })) } },
  { q: 'who reports directly to Krushil Gajjar', expect: { number: async (db) => db.collection('users').countDocuments({ reportingTo: await userId(db, 'Krushil Gajjar'), isActive: true }) } },
  // dates
  { q: 'how many tasks were created last month', expect: { number: n('tasks', { createdAt: { $gte: monthStart(-1), $lt: monthStart(0) } }) } },
  { q: 'how many tasks were created in October 2026', expect: { number: n('tasks', { createdAt: { $gte: d('2026-10-01'), $lt: d('2026-11-01') } }) } },
  { q: 'how many domains were completed last month', expect: { number: n('domains', { completeDate: { $gte: monthStart(-1), $lt: monthStart(0) } }) } },
  { q: 'how many tasks were assigned this month', expect: { number: n('tasks', { taskAssignedDate: { $gte: monthStart(0), $lt: monthStart(1) } }) } },
  // project codes
  { q: 'list all domains of RD-652', expect: { number: async (db) => db.collection('domains').countDocuments(await live(engine, 'domains', { taskId: await taskId(db, 'RD-652') })) } },
  { q: 'how many domains does OPS-275 have', expect: { number: async (db) => db.collection('domains').countDocuments(await live(engine, 'domains', { taskId: await taskId(db, 'OPS-275') })) } },
  // region / platform
  { q: 'how many app domains are there', expect: { number: n('domains', { typeOfPlatform: 'app' }) } },
  { q: 'how many domains are for both app and web', expect: { number: n('domains', { typeOfPlatform: 'both (app & web)' }) } },
  // grouping
  { q: 'how many domains per status', expect: { number: n('domains', { status: 'Terminated' }) } },
  { q: 'how many tasks per department', expect: { number: n('tasks', { department: 'R&D' }) } },
  // overdue = the dashboard's "Currently In Delay"; pending = the dashboard's Pending card (status "pending"); open = chatbot term
  { q: 'which domains are overdue', expect: { number: n('domains', CUR_DELAYED) } },
  { q: 'how many domains are running late', expect: { number: n('domains', CUR_DELAYED) } },
  { q: 'how many domains are still open', expect: { number: n('domains', OPEN) } },
  { q: 'how many domains are pending', expect: { number: n('domains', { status: 'pending' }) } },
  // QA
  { q: 'how many QA records failed', expect: { number: n('qadatas', { qaOutcome: 'QA Fail' }) } },
  { q: 'show qa pass rate per person', expect: { names: ['QA person', 'Pass rate'] } },
  // dynamic queries: field-to-field comparison, app words, explanations
  { q: 'how many domains were completed after their target date', expect: { number: async (db) => (await db.collection('domains').aggregate([{ $match: await live(engine, 'domains', { completeDate: { $ne: null }, targetDate: { $ne: null }, $expr: { $gt: ['$completeDate', '$targetDate'] } }) }, { $count: 'n' }]).toArray())[0]?.['n'] as number ?? 0 } },
  { q: 'in the dashboard I see 219 terminated domains, why is yours different?', expect: { number: n('domains', { status: 'Terminated' }) } },
  { q: 'how many dashboard tasks are there', expect: { number: n('tasks', { taskType: 'Dashboard' }) } },
  // ambiguity: ask, don't guess
  { q: 'how many domains is Ajay working on', expect: { names: ['Ajay Chauhan'] } },
  { q: 'how many domains are in xyzzy status', expect: { refuse: true } },
  { q: 'how many domains are under development in Xyzland', expect: { refuse: true } },
];

const numbersIn = (s: string): number[] => [...s.matchAll(/\d[\d,]*(\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, '')));

const argv = process.argv.slice(2);
/** --dry: no model; print what each tests/cases expectation evaluates to (checks the test data itself). */
const dry = argv.includes('--dry');
const filter = argv.filter((a) => !a.startsWith('--')).map((a) => a.toLowerCase());
const wanted = (text: string): boolean => !filter.length || filter.some((f) => text.toLowerCase().includes(f));
const fileCases = loadCaseFiles();
const dataCases: DataCase[] = fileCases.filter((c) => c.status !== 'awaiting-expectation' && c.expect && wanted(`${c.id} ${c.q}`));
const needExpectation = fileCases.filter((c) => c.status === 'awaiting-expectation' || !c.expect).length;
const isData = (c: Case | DataCase): c is DataCase => 'file' in c;
const cases: (Case | DataCase)[] = [...CASES.filter((c) => wanted(c.q)), ...dataCases];

const db = await connectDb();
const engine = new QueryEngine(db);
const docs = loadIndex()?.docs ?? [];
const graph = buildGraph({ db, engine, getDocs: () => docs });
const evaluator = new CaseEvaluator(db, engine);
if (dry) {
  let broken = 0;
  for (const c of dataCases) {
    try {
      const { detail } = await evaluator.check(c.expect as NonNullable<DataCase['expect']>, '');
      if (detail.startsWith('test data problem')) broken++;
      console.log(`${c.id.padEnd(10)} ${c.status === 'active' ? 'active ' : 'await  '} ${c.q}\n           ${detail}${c.qaExpected ? `  [QA expected: ${c.qaExpected}]` : ''}`);
    } catch (e) {
      broken++;
      console.log(`${c.id.padEnd(10)} BROKEN  ${c.q}\n           ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  await closeDb();
  console.log(`\n${dataCases.length} data cases, ${broken} with broken test data`);
  process.exit(broken ? 1 : 0);
}
// Everything below is also written to logs/golden/<date>_<time>.txt, line by line (a stopped run keeps its results).
mkdirSync('logs/golden', { recursive: true });
const reportFile = resolve('logs/golden', `${new Date().toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '')}${filter.length ? `_${filter.join('-').replace(/[^a-z0-9-]+/gi, '')}` : ''}.txt`);
const report = (line: string): void => { console.log(line); appendFileSync(reportFile, `${line}\n`); };
report(`golden run ${new Date().toISOString()}${filter.length ? `  filter: ${filter.join(' ')}` : ''}`);
report(`model ${loadConfig().chatModel}, ${cases.length} cases (${dataCases.length} from tests/cases), index ${docs.length} docs${needExpectation ? `; ${needExpectation} case(s) in tests/cases have no expectation yet` : ''}\n`);

let failed = 0;
let totalLlmCalls = 0;
let totalAttempts = 0;
let measured = 0;
const failures: string[] = [];
const awaiting: string[] = [];
for (const c of cases) {
  const t = Date.now();
  let ok = false;
  let detail = '';
  // Dashboard definition not known yet: run it and show it, but don't count it.
  const pending = isData(c) && c.status === 'awaiting-definition';
  const label = isData(c) ? `${c.id}  ${c.q}` : c.q;
  try {
    const r = await ask(graph, c.q);
    const ans = r.answer;
    if (isData(c)) {
      ({ ok, detail } = await evaluator.check(c.expect as NonNullable<DataCase['expect']>, ans));
      // "Must ask, not guess": the bot asking (clarify route / question) counts whatever words the model chose.
      if (!ok && c.expect && ('clarify' in c.expect) && (r.clarify || String(r.route) === 'clarify')) { ok = true; detail = 'asked the user'; }
      if (c.qaExpected) detail += `  [QA expected: ${c.qaExpected}]`;
    } else if ('number' in c.expect) {
      const want = await c.expect.number(db);
      ok = numbersIn(ans).includes(want);
      detail = `expected ${want}`;
    } else if ('names' in c.expect) {
      ok = c.expect.names.every((nm) => ans.toLowerCase().includes(nm.toLowerCase())); // headers' casing is presentation
      detail = `expected ${c.expect.names.join(', ')}`;
    } else {
      ok = REFUSAL.test(ans);
      detail = 'expected a question / refusal, not a guessed total';
    }
    const llmCalls = r.perf?.llmCalls ?? 0;
    const attempts = r.attempts ?? 0;
    totalLlmCalls += llmCalls;
    totalAttempts += attempts;
    measured++;
    const calls = r.toolRuns.map((x) => `${x.tool}${x.error ? '(error)' : ''}${x.notes?.length ? `[${x.notes.length} adjusted]` : ''}`).join(' > ') || r.route;
    const tag = pending ? (ok ? 'AWAIT+' : 'AWAIT-') : ok ? 'PASS' : 'FAIL';
    report(`${tag.padEnd(6)}  ${((Date.now() - t) / 1000).toFixed(1).padStart(5)}s  [${llmCalls} llm, ${attempts} att]  ${label}  —  ${calls}`);
    if (pending) awaiting.push(`${label}\n    ${ok ? 'matches' : 'differs from'} the tentative definition: ${detail}\n    answer: ${ans.replace(/\s+/g, ' ').slice(0, 200)}`);
    else if (!ok) failures.push(`${label}\n    ${detail}\n    calls: ${JSON.stringify(r.toolRuns.map((x) => ({ tool: x.tool, args: x.args, error: x.error, notes: x.notes })))}\n    answer: ${ans.replace(/\s+/g, ' ').slice(0, 300)}`);
  } catch (e) {
    report(`${pending ? 'AWAIT-' : 'FAIL  '}  ${label}  —  threw ${e instanceof Error ? e.message : String(e)}`);
    (pending ? awaiting : failures).push(`${label}\n    threw ${String(e)}`);
  }
  if (!ok && !pending) failed++;
}
await closeDb();
const counted = cases.length - cases.filter((c) => isData(c) && c.status === 'awaiting-definition').length;
if (failures.length) report('\n---- failures ----\n' + failures.join('\n\n'));
if (awaiting.length) report('\n---- awaiting the dashboard definition (not counted) ----\n' + awaiting.join('\n\n'));
report(`\n${counted - failed}/${counted} passed${awaiting.length ? `, ${awaiting.length} awaiting a definition` : ''}`);
if (measured > 0) {
  report(`avg llmCalls: ${(totalLlmCalls / measured).toFixed(2)}, avg attempts: ${(totalAttempts / measured).toFixed(2)}`);
}
console.log(`\nReport saved: ${reportFile}`);
process.exitCode = failed ? 1 : 0;
