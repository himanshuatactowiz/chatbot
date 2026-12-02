/**
 * Golden questions: real-style questions run through the WHOLE chain (rewrite -> extract -> route -> model ->
 * grounding -> tool -> answer) with the configured chat model, each checked against an answer computed directly
 * from Mongo. Run after every change to prompts, glossary, concepts, tools or the model:
 *
 *   npx tsx tests/golden.ts              # all cases (needs Ollama; ~10 s per question on CPU)
 *   npx tsx tests/golden.ts overdue qa   # only cases whose question contains one of these words
 *
 * Add every wrong answer you see (data/query-log.jsonl has them) as a new case here.
 */
import 'dotenv/config';
import type { Db } from 'mongodb';
import { QueryEngine } from '../src/analytics/engine.js';
import { closeDb, connectDb } from '../src/db/client.js';
import { ask, buildGraph } from '../src/graph/graph.js';
import { loadIndex } from '../src/index/store.js';
import { loadConfig } from '../src/config/loader.js';
import { live } from './live.js';

process.env['NO_QUERY_LOG'] = '1'; // keep test questions out of the real query log

type Expect =
  | { number: (db: Db) => Promise<number> }      // the exact number must appear in the answer
  | { names: string[] }                          // all of these must appear (e.g. a clarification listing people)
  | { refuse: true };                            // must ask / say it can't, never state a made-up total

interface Case { q: string; expect: Expect }

const n = (coll: string, filter: object) => async (db: Db): Promise<number> => db.collection(coll).countDocuments(await live(engine, coll, filter));
const DEV = { status: { $in: ['Under-Development', 'in-progress'] } };
const OPEN = { status: { $nin: ['submitted', 'Terminated'] } };
const d = (s: string): Date => new Date(`${s}T00:00:00Z`);
const now = new Date();
const monthStart = (offset: number): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
const taskId = async (db: Db, code: string): Promise<unknown> => (await db.collection('tasks').findOne({ projectCode: code }))?.['_id'];
const userId = async (db: Db, name: string): Promise<unknown> => (await db.collection('users').findOne({ name }))?.['_id'];

const CASES: Case[] = [
  // statuses (the original bug reports)
  { q: 'how many under development tasks are there', expect: { number: async (db) => (await db.collection('domains').distinct('taskId', await live(engine, 'domains', DEV))).length } },
  // tasks have no status: "tasks under development" = tasks with at least one domain under development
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
  // overdue / open (business definitions)
  { q: 'which domains are overdue', expect: { number: n('domains', { ...OPEN, targetDate: { $lt: now, $ne: null } }) } },
  { q: 'how many domains are running late', expect: { number: n('domains', { ...OPEN, targetDate: { $lt: now, $ne: null } }) } },
  { q: 'how many domains are still open', expect: { number: n('domains', OPEN) } },
  { q: 'how many domains are pending', expect: { number: n('domains', OPEN) } },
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

const REFUSAL = /couldn't|could not|not sure|did you mean|which one|no records|not valid|cannot|can't|isn't|is not a|not find/i;
const numbersIn = (s: string): number[] => [...s.matchAll(/\d[\d,]*(\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, '')));

const filter = process.argv.slice(2).map((a) => a.toLowerCase());
const cases = filter.length ? CASES.filter((c) => filter.some((f) => c.q.toLowerCase().includes(f))) : CASES;

const db = await connectDb();
const engine = new QueryEngine(db);
const docs = loadIndex()?.docs ?? [];
const graph = buildGraph({ db, engine, getDocs: () => docs });
console.log(`model ${loadConfig().chatModel}, ${cases.length} cases, index ${docs.length} docs\n`);

let failed = 0;
let totalLlmCalls = 0;
let totalAttempts = 0;
let measured = 0;
const failures: string[] = [];
for (const c of cases) {
  const t = Date.now();
  let ok = false;
  let detail = '';
  try {
    const r = await ask(graph, c.q);
    const ans = r.answer;
    if ('number' in c.expect) {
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
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${((Date.now() - t) / 1000).toFixed(1).padStart(5)}s  [${llmCalls} llm, ${attempts} att]  ${c.q}  —  ${calls}`);
    if (!ok) { failures.push(`${c.q}\n    ${detail}\n    calls: ${JSON.stringify(r.toolRuns.map((x) => ({ tool: x.tool, args: x.args, error: x.error, notes: x.notes })))}\n    answer: ${ans.replace(/\s+/g, ' ').slice(0, 300)}`); }
  } catch (e) {
    console.log(`FAIL  ${c.q}  —  threw ${e instanceof Error ? e.message : String(e)}`);
    failures.push(`${c.q}\n    threw ${String(e)}`);
  }
  if (!ok) failed++;
}
await closeDb();
if (failures.length) console.log('\n---- failures ----\n' + failures.join('\n\n'));
console.log(`\n${cases.length - failed}/${cases.length} passed`);
if (measured > 0) {
  console.log(`avg llmCalls: ${(totalLlmCalls / measured).toFixed(2)}, avg attempts: ${(totalAttempts / measured).toFixed(2)}`);
}
process.exitCode = failed ? 1 : 0;
