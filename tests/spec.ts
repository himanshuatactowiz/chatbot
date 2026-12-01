/**
 * Compiler test (no chat model): every example spec in config/examples.json must compile and run, and the ones
 * with a known truth must return exactly what a direct Mongo query returns.
 * Run: npx tsx tests/spec.ts
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import type { Db } from 'mongodb';
import { ClarifyError, QueryEngine } from '../src/analytics/engine.js';
import { closeDb, connectDb } from '../src/db/client.js';
import { SpecCompiler, type SpecResult } from '../src/semantic/compile.js';
import { PlanSchema } from '../src/semantic/spec.js';
import { resolvePeriod } from '../src/semantic/dates.js';
import { live } from './live.js';

let failed = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${detail}`}`); };

const db = await connectDb();
const engine = new QueryEngine(db);
const compiler = new SpecCompiler(engine, db);
const now = new Date();
const per = (t: string) => resolvePeriod(t, now)!;
const range = (t: string) => ({ $gte: per(t).start, $lt: per(t).end });
const n = async (c: string, f: object) => db.collection(c).countDocuments(await live(engine, c, f));
const DEV = { status: { $in: ['Under-Development', 'in-progress'] } };
const OPEN = { status: { $nin: ['submitted', 'Terminated'] } };
const id = async (c: string, f: object) => (await db.collection(c).findOne(f))?.['_id'];

/** Known truths keyed by example question: what the result's main number must be. */
const TRUTH: Record<string, (db: Db) => Promise<number>> = {
  'how many under development tasks are there': async () => (await db.collection('domains').distinct('taskId', await live(engine, 'domains', DEV))).length,
  'give me all the domains which are under development': () => n('domains', DEV),
  'How many domains are Terminated?': () => n('domains', { status: 'Terminated' }),
  'count the websites that are on hold': () => n('domains', { status: 'On-Hold' }),
  'how many domains were submitted after a delay': () => n('domains', { status: 'submitted', delayedCount: { $gt: 0 } }),
  'how many R&D tasks are there': () => n('tasks', { department: 'R&D' }),
  'how many POC tasks are in Operations': () => n('tasks', { taskType: 'POC', department: 'Operations' }),
  'how many tasks are completed': () => n('tasks', { completeDate: { $ne: null } }),
  'how many tasks are not completed yet': () => n('tasks', { completeDate: null }),
  'how many active developers are there': () => n('users', { role: 'Developer', isActive: true }),
  'how many domains is Ajay Chauhan working on': async () => n('domains', { developers: await id('users', { name: 'Ajay Chauhan' }) }),
  'how many tasks were created last month': () => n('tasks', { createdAt: range('last_month') }),
  'how many tasks were created in October 2026': () => n('tasks', { createdAt: range('2026-10') }),
  'how many domains were completed last month': () => n('domains', { completeDate: range('last_month') }),
  'tasks created in May 2026 that are still open': () => n('tasks', { createdAt: range('2026-05'), completeDate: null }),
  'list all domains of RD-652': async () => n('domains', { taskId: await id('tasks', { projectCode: 'RD-652' }) }),
  'how many domains does OPS-275 have': async () => n('domains', { taskId: await id('tasks', { projectCode: 'OPS-275' }) }),
  'how many domains per status': () => n('domains', { status: 'submitted' }),
  'how many tasks per department': () => n('tasks', { department: 'R&D' }),
  'which domains are overdue': () => n('domains', { ...OPEN, targetDate: { $lt: now, $ne: null } }),
  'how many domains are running late': () => n('domains', { ...OPEN, targetDate: { $lt: now, $ne: null } }),
  'how many domains are still open': () => n('domains', OPEN),
  'how many QA records failed': () => n('qadatas', { qaOutcome: 'QA Fail' }),
  'how many domains in India are terminated': () => n('domains', { Region: 'India', status: 'Terminated' }),
  'how many Operations domains are under development': async () => n('domains', { ...DEV, taskId: { $in: (await db.collection('tasks').find({ department: 'Operations' }, { projection: { _id: 1 } }).toArray()).map((t) => t['_id']) } }),
  'how many high complexity annotations are there': () => n('annotations', { complexity: 'High' }),
  'how many actions did Hrithik Joshi log last week': () => n('activitylogs', { changedBy: { $regex: '^Hrithik Joshi$', $options: 'i' }, timestamp: range('last_week') }),
  'how many team leads do we have': () => n('users', { role: 'TL' }),
  'how many domains were delayed at least once': () => n('domains', { delayedCount: { $gt: 0 } }),
  'how many web domains in United Kingdom are submitted': () => n('domains', { typeOfPlatform: 'web', Region: 'United Kingdom', status: 'submitted' }),
  'how many domains are due in the next 7 days': () => n('domains', { ...OPEN, targetDate: range('next_7_days') }),
  'R&D tasks with more than 3 domains': async () => {
    const rd = (await db.collection('tasks').find({ department: 'R&D' }, { projection: { _id: 1 } }).toArray()).map((t) => t['_id']);
    return (await db.collection('domains').aggregate([{ $match: { taskId: { $in: rd } } }, { $group: { _id: '$taskId', n: { $sum: 1 } } }, { $match: { n: { $gt: 3 } } }]).toArray()).length;
  },
  'how many developers worked on RD-652': async () => (await db.collection('domains').distinct('developers', await live(engine, 'domains', { taskId: await id('tasks', { projectCode: 'RD-652' }) }))).length,
};

/** The number a result stands for: count, list total, group total, a group-by's largest group, or the value. */
const mainNumbers = (r: SpecResult): number[] => [r.count, r.total, r.value, ...(r.groups ?? []).slice(0, 3).map((g) => g.value)].filter((x): x is number => typeof x === 'number');

const examples = JSON.parse(readFileSync('config/examples.json', 'utf8')) as { q: string; plan: unknown }[];
for (const ex of examples) {
  const plan = PlanSchema.safeParse(ex.plan);
  if (!plan.success) { check(`schema: ${ex.q}`, false, plan.error.message); continue; }
  if (plan.data.kind !== 'query' || !plan.data.spec) continue;
  try {
    const r = await compiler.run(plan.data.spec, now);
    const truth = TRUTH[ex.q];
    if (truth) {
      const want = await truth(db);
      check(`${ex.q} = ${want}`, mainNumbers(r).includes(want), `got ${JSON.stringify({ count: r.count, total: r.total, value: r.value, top: r.groups?.slice(0, 2) })}`);
    } else check(`runs: ${ex.q}`, true);
    if (process.argv.includes('-v')) console.log(`      ${r.interpretation}`);
  } catch (e) {
    check(`${ex.q}`, e instanceof ClarifyError, `threw ${e instanceof Error ? e.message : String(e)}`);
  }
}

// repair messages for bad specs (fed back to the model)
for (const [name, spec, expect] of [
  ['unknown field lists valid fields', { entity: 'domains', mode: 'count', filters: [{ field: 'domainType', op: 'eq', value: 'web' }], segments: [], groupBy: [], fields: [] }, 'Valid fields'],
  ['unknown segment lists segments', { entity: 'domains', mode: 'count', filters: [], segments: ['late_ones'], groupBy: [], fields: [] }, 'Segments:'],
  ['bad date token explains tokens', { entity: 'tasks', mode: 'count', filters: [{ field: 'createdAt', op: 'eq', value: 'sometime' }], segments: [], groupBy: [], fields: [] }, 'last_month'],
] as const) {
  try { await compiler.run(spec as never, now); check(name, false, 'did not throw'); }
  catch (e) { check(name, e instanceof Error && e.message.includes(expect), String(e)); }
}

await closeDb();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exitCode = failed ? 1 : 0;
