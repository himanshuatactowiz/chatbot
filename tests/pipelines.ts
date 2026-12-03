/**
 * Example pipelines (no chat model): every data example in config/examples.json must validate and run, and the ones
 * with a known truth must return exactly what a direct Mongo query returns (same live-record rule).
 * Run: npx tsx tests/pipelines.ts
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { ClarifyError, QueryEngine } from '../src/analytics/engine.js';
import { buildEnvelope, envelopeMarkdown } from '../src/answer/envelope.js';
import { closeDb, connectDb } from '../src/db/client.js';
import { QueryExecutor, type QueryRun } from '../src/query/execute.js';
import { resolvePeriod } from '../src/semantic/dates.js';
import { Extractor } from '../src/analytics/extract.js';
import { recordQueries } from '../src/semantic/record.js';
import { PlanSchema, type Plan } from '../src/semantic/spec.js';
import { CaseEvaluator, loadCaseFiles } from './cases.js';
import { live } from './live.js';

let failed = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${detail}`}`); };

const db = await connectDb();
const engine = new QueryEngine(db);
const exec = new QueryExecutor(engine, db);
const now = new Date();
const range = (t: string) => { const p = resolvePeriod(t, now)!; return { $gte: p.start, $lt: p.end }; };
const n = async (c: string, f: object) => db.collection(c).countDocuments(await live(engine, c, f));
const DEV = { status: { $in: ['Under-Development', 'in-progress'] } };
const OPEN = { status: { $nin: ['submitted', 'Terminated'] } };
// TMS dashboard rules, written out in plain Mongo (independent of config/glossary.json, which the examples use).
const CUR_DELAYED = { status: { $in: ['delayed', 'in-progress', 'Under-Development', 'Submitted For QA', 'ReviewPending', 'QA Pass', 'QA Fail', 'QA Doubt', 'QA Running', 'QA Pending', 'QA Reject'] }, $or: [{ status: 'delayed' }, { delayedCount: { $gte: 1 } }, { targetDate: { $lt: now } }] };
const SUB_DELAYED = { status: 'submitted', 'developers.0': { $exists: true }, $or: [{ delayedCount: { $gte: 1 } }, { $expr: { $and: [{ $eq: [{ $type: '$completeDate' }, 'date'] }, { $eq: [{ $type: '$targetDate' }, 'date'] }, { $gt: ['$completeDate', '$targetDate'] }] } }] };
const distinctTasks = async (f: object) => (await db.collection('domains').distinct('taskId', await live(engine, 'domains', f))).length;
const id = async (c: string, f: object) => (await db.collection(c).findOne(f))?.['_id'];
const tasksOf = async (f: object) => (await db.collection('tasks').find(f, { projection: { _id: 1 } }).toArray()).map((t) => t['_id']);

/** Known truths keyed by example question: the number the answer must contain. */
const TRUTH: Record<string, () => Promise<number>> = {
  'How many domains are Terminated?': () => n('domains', { status: 'Terminated' }),
  'count the websites that are on hold': () => n('domains', { status: 'On-Hold' }),
  'how many tasks are on hold': async () => (await db.collection('domains').distinct('taskId', await live(engine, 'domains', { status: 'On-Hold' }))).length,
  'how many under development tasks are there': async () => (await db.collection('domains').distinct('taskId', await live(engine, 'domains', DEV))).length,
  'give me all the domains which are under development': () => n('domains', DEV),
  'how many domains were submitted after a delay': () => n('domains', { status: 'submitted', delayedCount: { $gt: 0 } }),
  'how many R&D tasks are there': () => n('tasks', { department: 'R&D' }),
  'how many POC tasks are in Operations': () => n('tasks', { taskType: 'POC', department: 'Operations' }),
  'how many dashboard tasks are there': () => n('tasks', { taskType: 'Dashboard' }),
  'how many tasks are completed': () => n('tasks', { completeDate: { $ne: null } }),
  'how many tasks are not completed yet': () => n('tasks', { completeDate: null }),
  'how many active developers are there': () => n('users', { role: 'Developer', isActive: true }),
  'how many team leads do we have': () => n('users', { role: 'TL' }),
  'how many domains is Ajay Chauhan working on': async () => n('domains', { developers: await id('users', { name: 'Ajay Chauhan' }) }),
  'how many tasks were created last month': () => n('tasks', { createdAt: range('last_month') }),
  'how many tasks were created in October 2026': () => n('tasks', { createdAt: range('2026-10') }),
  'how many domains were completed last month': () => n('domains', { completeDate: range('last_month') }),
  'tasks created in May 2026 that are still open': () => n('tasks', { createdAt: range('2026-05'), completeDate: null }),
  'list all domains of RD-652': async () => n('domains', { taskId: await id('tasks', { projectCode: 'RD-652' }) }),
  'how many domains does OPS-275 have': async () => n('domains', { taskId: await id('tasks', { projectCode: 'OPS-275' }) }),
  'how many developers worked on RD-652': async () => (await db.collection('domains').distinct('developers', await live(engine, 'domains', { taskId: await id('tasks', { projectCode: 'RD-652' }) }))).length,
  'which domains are overdue': () => n('domains', CUR_DELAYED),
  'how many task is currently in delay?': () => distinctTasks(CUR_DELAYED),
  'how many tasks are delayed': () => distinctTasks({ status: 'delayed' }),
  'how many pending tasks are there': () => n('domains', { status: 'pending' }),
  'how many tasks are under development': () => n('domains', { status: 'Under-Development' }),
  'how many tasks are submitted delayed': () => n('domains', SUB_DELAYED),
  'how many tasks are in QA pending': () => n('domains', { status: 'QA Pending' }),
  'how many domains are not feasible': () => n('domains', { status: 'submitted', 'submission.feasible': { $nin: [true, 'true'] }, 'submission.partialFeasible': { $nin: [true, 'true'] } }),
  'how many projects are posted to the client': () => n('domains', { status: 'submitted', 'submission.feasible': { $in: [true, 'true'] }, postedToClient: true }),
  'how many domains were submitted on time': () => n('domains', { status: 'submitted', delayedCount: 0, $or: [{ targetDate: null }, { $expr: { $lte: ['$completeDate', '$targetDate'] } }] }),
  'how many domains are on the R&D tasks page': async () => (await db.collection('domains').aggregate([{ $match: await live(engine, 'domains', {}) }, { $lookup: { from: 'tasks', localField: 'taskId', foreignField: '_id', as: 't' } }, { $match: { $or: [{ 't.taskType': 'R&D' }, { status: 'in-R&D' }, { inRDCount: { $gt: 0 } }] } }, { $count: 'n' }]).toArray())[0]?.['n'] ?? 0,
  'how many domains are still open': () => n('domains', OPEN),
  'how many domains are open': () => n('domains', OPEN),
  'how many open tasks are there': () => distinctTasks(OPEN),
  'how many tasks are feasible': () => distinctTasks({ status: 'submitted', 'submission.feasible': { $in: [true, 'true'] } }),
  'how many domains are due in the next 7 days': () => n('domains', { ...OPEN, targetDate: range('next_7_days') }),
  'how many domains were completed after their target date': async () => (await db.collection('domains').aggregate([{ $match: await live(engine, 'domains', { completeDate: { $ne: null }, targetDate: { $ne: null }, $expr: { $gt: ['$completeDate', '$targetDate'] } }) }, { $count: 'n' }]).toArray())[0]?.['n'] ?? 0,
  'how many domains in India are terminated': () => n('domains', { Region: 'India', status: 'Terminated' }),
  'how many web domains in United Kingdom are submitted': () => n('domains', { typeOfPlatform: 'web', Region: 'United Kingdom', status: 'submitted' }),
  'how many Operations domains are under development': async () => n('domains', { ...DEV, taskId: { $in: await tasksOf({ department: 'Operations' }) } }),
  'R&D tasks with more than 3 domains': async () => (await db.collection('domains').aggregate([{ $match: await live(engine, 'domains', { taskId: { $in: await tasksOf({ department: 'R&D' }) } }) }, { $group: { _id: '$taskId', n: { $sum: 1 } } }, { $match: { n: { $gt: 3 } } }]).toArray()).length,
  'how many QA records failed': () => n('qadatas', { qaOutcome: 'QA Fail' }),
  'how many high complexity annotations are there': () => n('annotations', { complexity: 'High' }),
  'how many actions did Hrithik Joshi log last week': () => n('activitylogs', { changedBy: 'Hrithik Joshi', timestamp: range('last_week') }),
  'who reports to Krushil Gajjar': async () => n('users', { reportingTo: await id('users', { name: 'Krushil Gajjar' }), isActive: true }),
  'in the dashboard I am seeing 219 terminated domains, why is your number different': () => n('domains', { status: 'Terminated' }),
};

const numbersIn = (s: string): number[] => [...s.matchAll(/\d[\d,]*(\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, '')));

const examples = JSON.parse(readFileSync('config/examples.json', 'utf8')) as { q: string; plan: unknown }[];
let ran = 0;
for (const ex of examples) {
  const parsed = PlanSchema.safeParse(ex.plan);
  if (!parsed.success) { check(`valid plan: ${ex.q}`, false, parsed.error.message.slice(0, 200)); continue; }
  let plan = parsed.data;
  if (plan.route === 'record') plan = { ...plan, queries: await recordQueries(plan.entities ?? [], engine) };
  else if (plan.route !== 'data') continue;
  try {
    const runs: QueryRun[] = [];
    for (const q of plan.queries) runs.push(await exec.run(await exec.prepare(q, now)));
    ran++;
    const md = envelopeMarkdown(buildEnvelope(runs, plan));
    const truth = TRUTH[ex.q];
    if (truth) {
      const want = await truth();
      check(`${ex.q} = ${want}`, numbersIn(md).includes(want), md.replace(/\s+/g, ' ').slice(0, 220));
    } else check(`runs: ${ex.q}`, runs.every((r) => !r.error), '');
  } catch (e) {
    check(`runs: ${ex.q}`, e instanceof ClarifyError, e instanceof Error ? e.message.slice(0, 220) : String(e));
  }
}
// Record cards (no model): every active tests/cases question that names a task or website and expects stored
// values must get them on the card built from what the extractor recognises in the question.
const extractor = new Extractor(engine);
const evaluator = new CaseEvaluator(db, engine);
for (const c of loadCaseFiles()) {
  if (c.status !== 'active' || !c.expect || !('values' in c.expect || 'all' in c.expect)) continue;
  // Only questions about one named task / website (the record route); lists and tables are checked by golden.ts.
  if (!/\$taskCode|projectCode|"name"/.test(JSON.stringify(c.expect))) continue;
  const ex = await extractor.extract(c.q);
  const entities: NonNullable<Plan['entities']> = [
    ...ex.codes.map((key) => ({ kind: 'task' as const, key })),
    ...ex.sites.flatMap((x) => x.names.slice(0, 1).map((key) => ({ kind: 'domain' as const, key }))),
  ];
  if (!entities.length) { check(`record card ${c.id}: entity recognised in "${c.q}"`, false, 'no project code or website recognised'); continue; }
  const queries = await recordQueries(entities, engine);
  const runs: QueryRun[] = [];
  for (const q of queries) runs.push(await exec.run(await exec.prepare(q, now)));
  const md = envelopeMarkdown(buildEnvelope(runs, { route: 'record', queries, termsNotUsed: [] }));
  const v = await evaluator.check(c.expect, md);
  check(`record card ${c.id}: ${c.q}`, v.ok, v.detail);
}

// Only verify TRUTH entries whose example is present in config/examples.json.
for (const q of Object.keys(TRUTH)) if (!examples.some((e) => e.q === q)) delete TRUTH[q];
console.log(`\n${ran} example plans ran`);
await closeDb();
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exitCode = failed ? 1 : 0;
