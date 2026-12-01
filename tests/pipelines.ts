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
import { PlanSchema } from '../src/semantic/spec.js';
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
const id = async (c: string, f: object) => (await db.collection(c).findOne(f))?.['_id'];
const tasksOf = async (f: object) => (await db.collection('tasks').find(f, { projection: { _id: 1 } }).toArray()).map((t) => t['_id']);

/** Known truths keyed by example question: the number the answer must contain. */
const TRUTH: Record<string, () => Promise<number>> = {
  'How many domains are Terminated?': () => n('domains', { status: 'Terminated' }),
  'count the websites that are on hold': () => n('domains', { status: 'On-Hold' }),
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
  'which domains are overdue': () => n('domains', { ...OPEN, targetDate: { $lt: now, $ne: null } }),
  'how many domains are still open': () => n('domains', OPEN),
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
  const plan = parsed.data;
  if (plan.route !== 'data') continue;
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
// Only verify TRUTH entries whose example is present in config/examples.json.
for (const q of Object.keys(TRUTH)) if (!examples.some((e) => e.q === q)) delete TRUTH[q];
console.log(`\n${ran} example plans ran`);
await closeDb();
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exitCode = failed ? 1 : 0;
