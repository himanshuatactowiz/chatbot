/**
 * Question bank: hundreds of questions generated from the live data, each with the correct answer computed
 * directly from Mongo, run through the full chatbot, and written to a spreadsheet for manual review.
 *
 *   npx tsx tests/question-bank.ts                 # generate + ask the bot (needs Ollama; slow questions ~10-30 s)
 *   npx tsx tests/question-bank.ts --no-bot        # only questions + correct answers (fast)
 *   npx tsx tests/question-bank.ts --only people   # one category (see CATEGORY names below)
 *   npx tsx tests/question-bank.ts --limit 50
 *
 * Output (git-ignored, contains internal data): data/question-bank/bank-<date>.csv (+ .json).
 * Columns: id, category, question, correct answer (DB), how it was computed, bot answer, bot route/tools,
 * auto check (PASS / FAIL / REVIEW), seconds, and empty "manual verdict" / "reviewer notes" columns.
 * Rows are written as they finish, so a long run can be opened before it ends.
 */
import 'dotenv/config';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Db, Document } from 'mongodb';
import { QueryEngine } from '../src/analytics/engine.js';
import { closeDb, connectDb } from '../src/db/client.js';
import { loadConfig } from '../src/config/loader.js';
import { ask, buildGraph } from '../src/graph/graph.js';
import { loadIndex } from '../src/index/store.js';

process.env['NO_QUERY_LOG'] = '1';

type Check =
  | { kind: 'number'; value: number }          // this exact number must appear in the answer
  | { kind: 'all'; values: string[] }          // every value must appear
  | { kind: 'any'; values: string[] }          // at least one must appear
  | { kind: 'refuse' }                         // must ask / say it can't — never a made-up total
  | { kind: 'review' };                        // no automatic check: compare by hand

interface BankCase { id: string; category: string; q: string; expected: string; how: string; check: Check }

// ---------------------------------------------------------------- generation
async function generate(db: Db): Promise<BankCase[]> {
  const out: BankCase[] = [];
  const counters = new Map<string, number>();
  const add = (category: string, q: string, expected: number | string | string[], how: string, check?: Check): void => {
    const n = (counters.get(category) ?? 0) + 1;
    counters.set(category, n);
    const exp = Array.isArray(expected) ? expected.join(', ') : String(expected);
    const ck: Check = check ?? (typeof expected === 'number' ? { kind: 'number', value: expected } : Array.isArray(expected) ? { kind: 'all', values: expected } : { kind: 'all', values: [expected] });
    out.push({ id: `${category}-${String(n).padStart(3, '0')}`, category, q, expected: exp || '(none)', how, check: ck });
  };
  const count = (coll: string, f: Document): Promise<number> => db.collection(coll).countDocuments(f);
  const users = await db.collection('users').find({}, { projection: { name: 1, role: 1, department: 1, isActive: 1, reportingTo: 1 } }).toArray();
  const nameOf = new Map(users.map((u) => [String(u['_id']), String(u['name'] ?? '')]));
  const names = (ids: unknown): string[] => (Array.isArray(ids) ? ids : ids ? [ids] : []).map((i) => nameOf.get(String(i)) ?? '').filter(Boolean);
  const top = async (coll: string, field: string, match: Document = {}, lim = 10): Promise<{ v: unknown; n: number }[]> =>
    (await db.collection(coll).aggregate([{ $match: { ...match, [field]: { $nin: [null, ''] } } }, { $group: { _id: `$${field}`, n: { $sum: 1 } } }, { $sort: { n: -1, _id: 1 } }, { $limit: lim }]).toArray()).map((r) => ({ v: r['_id'], n: r['n'] as number }));
  const now = new Date();
  const mStart = (off: number): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + off, 1));
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const OPEN = { status: { $nin: ['submitted', 'Terminated'] } };
  const DEV = { status: { $in: ['Under-Development', 'in-progress'] } };

  // ---- domain statuses (stored names and everyday wording) ----
  const statuses = await top('domains', 'status', {}, 20);
  for (const { v, n } of statuses) {
    add('status', `how many domains are ${String(v)}`, n, `domains.status = "${String(v)}"`);
    add('status', `list the domains with status ${String(v)}`, n, `domains.status = "${String(v)}" (total in list)`);
  }
  const wording: [string, Document, string][] = [
    ['how many domains are completed', { status: 'submitted' }, 'completed = submitted'],
    ['how many websites have been delivered', { status: 'submitted' }, 'delivered = submitted'],
    ['how many domains got cancelled', { status: 'Terminated' }, 'cancelled = Terminated'],
    ['how many domains are paused', { status: 'On-Hold' }, 'paused = On-Hold'],
    ['how many domains are on hold right now', { status: 'On-Hold' }, 'on hold = On-Hold'],
    ['how many domains are under development', DEV, 'under development = Under-Development + in-progress'],
    ['how many domains are in progress', DEV, 'in progress = Under-Development + in-progress'],
    ['count of ongoing domains', DEV, 'ongoing = Under-Development + in-progress'],
    ['how many domains are in research', { status: 'in-R&D' }, 'in research = in-R&D'],
    ['how many domains are waiting for review', { status: 'ReviewPending' }, 'waiting for review = ReviewPending'],
    ['how many domains failed QA', { status: 'QA Fail' }, 'failed QA = status QA Fail'],
    ['how many domains have the exact status Under-Development', { status: 'Under-Development' }, 'exact stored value only'],
    ['how many domains have the exact status in-progress', { status: 'in-progress' }, 'exact stored value only'],
  ];
  for (const [q, f, how] of wording) add('status-wording', q, await count('domains', f), how);
  const devTasks = (await db.collection('domains').distinct('taskId', DEV)).length;
  add('status-wording', 'how many under development tasks are there', devTasks, 'distinct tasks having a domain Under-Development or in-progress');
  add('status-wording', 'give me all the tasks who are under development', await count('domains', DEV), 'one row per domain (Under-Development + in-progress)');
  add('status-wording', 'now give me all the domains which are under development', await count('domains', DEV), 'Under-Development + in-progress');
  add('status-wording', 'how many projects are on hold', (await db.collection('domains').distinct('taskId', { status: 'On-Hold' })).length, 'distinct tasks having an On-Hold domain');
  add('status-wording', 'how many tasks are in R&D stage', (await db.collection('domains').distinct('taskId', { status: 'in-R&D' })).length, 'distinct tasks having an in-R&D domain');
  add('status-wording', 'how many tasks have terminated domains', (await db.collection('domains').distinct('taskId', { status: 'Terminated' })).length, 'distinct tasks having a Terminated domain');

  // ---- task fields ----
  for (const { v, n } of await top('tasks', 'department')) add('task-fields', `how many ${String(v)} tasks are there`, n, `tasks.department = "${String(v)}"`);
  for (const { v, n } of await top('tasks', 'taskType')) add('task-fields', `how many ${String(v)} tasks do we have`, n, `tasks.taskType = "${String(v)}"`);
  for (const { v, n } of await top('tasks', 'industryType', {}, 9)) add('task-fields', `how many ${String(v)} projects are there`, n, `tasks.industryType = "${String(v)}"`);
  for (const { v, n } of await top('tasks', 'typeOfDelivery')) add('task-fields', `how many tasks have delivery type ${String(v)}`, n, `tasks.typeOfDelivery = "${String(v)}"`);
  for (const f of ['Daily', 'Weekly', 'Monthly']) add('task-fields', `how many ${f.toLowerCase()} tasks are there`, await count('tasks', { frequency: f }), `tasks.frequency = "${f}" exactly (combined values like "Daily,Weekly" not counted)`);
  add('task-fields', 'how many once-off tasks are there', await count('tasks', { frequency: { $regex: '^once[\\s-]?off$', $options: 'i' } }), 'frequency Once-Off + Once-off + Once Off (three spellings in the data)');
  add('task-fields', 'how many tasks are completed', await count('tasks', { completeDate: { $ne: null } }), 'tasks with a completeDate');
  add('task-fields', 'how many tasks are not completed yet', await count('tasks', { completeDate: null }), 'tasks without a completeDate');
  add('task-fields', 'how many tasks are there in total', await count('tasks', {}), 'all tasks');
  add('task-fields', 'how many tasks were reopened at least once', await count('tasks', { reopenCount: { $gt: 0 } }), 'reopenCount > 0');
  add('task-fields', 'how many tasks were escalated', await count('tasks', { escalationCount: { $gt: 0 } }), 'escalationCount > 0');
  add('task-fields', 'how many tasks have no industry type set', await count('tasks', { industryType: { $in: [null, ''] } }), 'industryType missing, null or empty');

  // ---- combinations ----
  for (const dept of ['R&D', 'Operations']) for (const tt of ['Feasibility Check & Sample', 'R&D', 'POC', 'Dashboard']) {
    add('combinations', `how many ${tt} tasks are in the ${dept} department`, await count('tasks', { department: dept, taskType: tt }), `department = ${dept} AND taskType = ${tt}`);
  }
  const regions = (await top('domains', 'Region', {}, 10)).map((r) => String(r.v));
  for (const reg of regions.slice(0, 5)) for (const st of ['submitted', 'Terminated', 'in-R&D']) {
    add('combinations', `how many domains in ${reg} are ${st}`, await count('domains', { Region: reg, status: st }), `Region = ${reg} AND status = ${st}`);
  }
  for (const pf of ['web', 'app', 'both (app & web)']) for (const st of ['submitted', 'Terminated']) {
    add('combinations', `how many ${pf === 'both (app & web)' ? 'app and web' : pf} domains are ${st}`, await count('domains', { typeOfPlatform: pf, status: st }), `typeOfPlatform = ${pf} AND status = ${st}`);
  }
  for (const ind of ['E-Commerce', 'Travel & Tourism', 'Food & Beverage', 'Quick Commerce (Q-Commerce)']) for (const dept of ['R&D', 'Operations']) {
    add('combinations', `how many ${ind} tasks in ${dept}`, await count('tasks', { industryType: ind, department: dept }), `industryType = ${ind} AND department = ${dept}`);
  }

  // ---- regions & platforms ----
  for (const reg of regions) add('region-platform', `how many domains are in ${reg}`, await count('domains', { Region: reg }), `domains.Region = ${reg}`);
  for (const reg of regions.slice(0, 3)) add('region-platform', `list domains in ${reg} that are under development`, await count('domains', { Region: reg, ...DEV }), `Region = ${reg} AND status Under-Development/in-progress`);
  add('region-platform', 'how many web domains are there', await count('domains', { typeOfPlatform: 'web' }), 'typeOfPlatform = web');
  add('region-platform', 'how many app domains are there', await count('domains', { typeOfPlatform: 'app' }), 'typeOfPlatform = app');
  add('region-platform', 'how many domains are for both app and web', await count('domains', { typeOfPlatform: 'both (app & web)' }), 'typeOfPlatform = both (app & web)');
  add('region-platform', 'how many domains have no region set', await count('domains', { Region: { $in: [null, ''] } }), 'Region missing/empty');

  // ---- other domain fields ----
  for (const { v, n } of await top('domains', 'salesOutcome')) add('domain-fields', `how many domains have sales outcome ${String(v)}`, n, `salesOutcome = ${String(v)}`);
  for (const { v, n } of await top('domains', 'feasibilityCategory')) add('domain-fields', `how many domains were not feasible because of ${String(v)}`, n, `feasibilityCategory = ${String(v)}`);
  for (const c of ['Low', 'Medium', 'High', 'Very High']) add('domain-fields', `how many domains have ${c.toLowerCase()} complexity`, await count('domains', { 'submission.complexity': c }), `submission.complexity = ${c}`);
  add('domain-fields', 'how many domains were delayed at least once', await count('domains', { delayedCount: { $gt: 0 } }), 'delayedCount > 0');
  add('domain-fields', 'how many domains were rejected at least once', await count('domains', { rejectDomainCount: { $gt: 0 } }), 'rejectDomainCount > 0');
  add('domain-fields', 'how many domains were posted to the client', await count('domains', { postedToClient: true }), 'postedToClient = true');
  add('domain-fields', 'how many domains skipped QA', await count('domains', { qaSkipped: true }), 'qaSkipped = true');
  add('domain-fields', 'how many domains are there in total', await count('domains', {}), 'all domains');

  // ---- dates ----
  const byMonth = await db.collection('tasks').aggregate([{ $match: { createdAt: { $ne: null } } }, { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } }, n: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray();
  for (const r of byMonth) {
    const [y, m] = String(r['_id']).split('-').map(Number) as [number, number];
    add('dates', `how many tasks were created in ${MONTHS[m - 1]} ${y}`, r['n'] as number, `tasks.createdAt in ${String(r['_id'])}`);
  }
  for (let off = -6; off <= -1; off++) {
    const a = mStart(off); const b = mStart(off + 1);
    const label = `${MONTHS[a.getUTCMonth()]} ${a.getUTCFullYear()}`;
    add('dates', `how many domains were completed in ${label}`, await count('domains', { completeDate: { $gte: a, $lt: b } }), `domains.completeDate in ${label}`);
    add('dates', `how many tasks were assigned in ${label}`, await count('tasks', { taskAssignedDate: { $gte: a, $lt: b } }), `tasks.taskAssignedDate in ${label}`);
  }
  const day = 86_400_000;
  const today0 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const rel: [string, string, string, Date, Date][] = [
    ['how many tasks were created last month', 'tasks', 'createdAt', mStart(-1), mStart(0)],
    ['how many tasks were created this month', 'tasks', 'createdAt', mStart(0), mStart(1)],
    ['how many tasks were created this year', 'tasks', 'createdAt', new Date(Date.UTC(now.getUTCFullYear(), 0, 1)), new Date(Date.UTC(now.getUTCFullYear() + 1, 0, 1))],
    ['how many tasks were created in the last 30 days', 'tasks', 'createdAt', new Date(today0.getTime() - 30 * day), new Date(today0.getTime() + day)],
    ['how many domains were assigned in the last 7 days', 'domains', 'assignDate', new Date(today0.getTime() - 7 * day), new Date(today0.getTime() + day)],
    ['how many domains were completed last month', 'domains', 'completeDate', mStart(-1), mStart(0)],
    ['how many domains were assigned today', 'domains', 'assignDate', today0, new Date(today0.getTime() + day)],
    ['how many tasks were completed last month', 'tasks', 'completeDate', mStart(-1), mStart(0)],
    ['how many domains are due this month', 'domains', 'targetDate', mStart(0), mStart(1)],
  ];
  for (const [q, coll, f, a, b] of rel) add('dates', q, await count(coll, { [f]: { $gte: a, $lt: b } }), `${coll}.${f} >= ${a.toISOString().slice(0, 10)} and < ${b.toISOString().slice(0, 10)}`);

  // ---- project codes ----
  const tasks = await db.collection('tasks').find({ projectCode: { $type: 'string' } }, { projection: { projectCode: 1, title: 1, assignedTo: 1, assignedToTL: 1, taskAssignedDate: 1, department: 1 } }).sort({ createdAt: -1 }).limit(400).toArray();
  const domCount = new Map((await db.collection('domains').aggregate([{ $group: { _id: '$taskId', n: { $sum: 1 } } }]).toArray()).map((r) => [String(r['_id']), r['n'] as number]));
  const pick = [...tasks.filter((t) => String(t['projectCode']).startsWith('RD-')).filter((t) => domCount.get(String(t['_id']))).slice(0, 12),
    ...tasks.filter((t) => String(t['projectCode']).startsWith('OPS-')).filter((t) => domCount.get(String(t['_id']))).slice(0, 6)];
  for (const t of pick) {
    const code = String(t['projectCode']);
    add('project-code', `how many domains does ${code} have`, domCount.get(String(t['_id'])) ?? 0, `domains with taskId of ${code}`);
    add('project-code', `what is the title of ${code}`, String(t['title'] ?? ''), `tasks.title of ${code}`);
    const devs = names(t['assignedTo']);
    if (devs.length) add('project-code', `who is assigned to ${code}`, devs, `tasks.assignedTo of ${code}`);
    const tls = names(t['assignedToTL']);
    if (tls.length) add('project-code', `who is the team lead of ${code}`, tls, `tasks.assignedToTL of ${code}`);
    const st = (await db.collection('domains').distinct('status', { taskId: t['_id'] })).map(String);
    add('project-code', `what is the status of the domains in ${code}`, st, `distinct domains.status of ${code}`);
  }

  // ---- people ----
  const devTop = await db.collection('domains').aggregate([{ $unwind: '$developers' }, { $group: { _id: '$developers', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 12 }]).toArray();
  for (const r of devTop) {
    const nm = nameOf.get(String(r['_id'])); if (!nm) continue;
    add('people', `how many domains is ${nm} working on`, r['n'] as number, `domains where developers includes ${nm}`);
    add('people', `how many domains has ${nm} submitted`, await count('domains', { developers: r['_id'], status: 'submitted' }), `developers includes ${nm} AND status submitted`);
  }
  const withBoss = users.filter((u) => Array.isArray(u['reportingTo']) && (u['reportingTo'] as unknown[]).length && u['isActive'] === true).slice(0, 10);
  for (const u of withBoss) add('people', `who does ${String(u['name'])} report to`, names(u['reportingTo']), `users.reportingTo of ${String(u['name'])}`);
  const bosses = users.filter((u) => ['TL', 'Manager', 'Head', 'ATL', 'QATL'].includes(String(u['role'])) && u['isActive'] === true).slice(0, 10);
  for (const b of bosses) add('people', `who reports directly to ${String(b['name'])}`, await count('users', { reportingTo: b['_id'], isActive: true }), `active users whose reportingTo includes ${String(b['name'])}`);
  const roleSample = [...users].filter((u) => u['isActive'] === true).sort((a, b) => String(a['name']).localeCompare(String(b['name']))).filter((_, i) => i % 15 === 0).slice(0, 10);
  for (const u of roleSample) add('people', `what is the role of ${String(u['name'])}`, String(u['role'] ?? ''), `users.role of ${String(u['name'])}`);
  for (const b of bosses.filter((x) => x['role'] === 'TL').slice(0, 5)) add('people', `how many tasks is ${String(b['name'])} team lead for`, await count('tasks', { assignedToTL: b['_id'] }), `tasks.assignedToTL includes ${String(b['name'])}`);

  // ---- users ----
  for (const { v, n } of await top('users', 'role', {}, 20)) add('users', `how many ${String(v)} users are there`, n, `users.role = ${String(v)} (active and inactive)`);
  add('users', 'how many active employees are there', await count('users', { isActive: true }), 'isActive = true');
  add('users', 'how many inactive users are there', await count('users', { isActive: false }), 'isActive = false');
  add('users', 'how many active developers are there', await count('users', { role: 'Developer', isActive: true }), 'role Developer AND isActive');
  add('users', 'how many developers have left (inactive)', await count('users', { role: 'Developer', isActive: false }), 'role Developer AND not active');
  for (const d of ['Operations', 'R&D', 'Sales']) add('users', `how many people are in the ${d} department`, await count('users', { department: d }), `users.department = ${d}`);
  add('users', 'how many team leads do we have', await count('users', { role: 'TL' }), 'role = TL');
  add('users', 'how many testers are there', await count('users', { role: 'QA' }), 'tester = QA');

  // ---- QA ----
  const pass = await count('qadatas', { qaOutcome: 'QA Pass' }); const fail = await count('qadatas', { qaOutcome: 'QA Fail' }); const doubt = await count('qadatas', { qaOutcome: 'QA Doubt' });
  add('qa', 'what is the overall QA pass rate', `${Math.round((pass / Math.max(pass + fail + doubt, 1)) * 1000) / 10}%`, 'QA Pass / (Pass + Fail + Doubt), pending excluded', { kind: 'any', values: [`${Math.round((pass / Math.max(pass + fail + doubt, 1)) * 1000) / 10}`] });
  add('qa', 'how many QA records failed', fail, 'qaOutcome = QA Fail');
  add('qa', 'how many QA records passed', pass, 'qaOutcome = QA Pass');
  add('qa', 'how many QA reviews are still pending', await count('qadatas', { qaOutcome: null }), 'qaOutcome missing/null');
  add('qa', 'how many QA records are there', await count('qadatas', {}), 'all QA records');
  add('qa', 'how many QA records went to a second round', await count('qadatas', { round: 2 }), 'round = 2');
  add('qa', 'show qa pass rate per person', 'table per QA person', 'qa_pass_rate grouped by timeLogs.qaPersonName', { kind: 'all', values: ['Pass rate'] });
  const avgMs = (await db.collection('qadatas').aggregate([{ $group: { _id: null, v: { $avg: '$totalQATimeMs' } } }]).toArray())[0]?.['v'] as number | undefined;
  add('qa', 'what is the average QA time', avgMs ? `${Math.round(avgMs / 60000)} min (simple average over all records)` : 'n/a', 'avg(totalQATimeMs) / 60000 — the bot averages per outcome group, so small differences are expected', { kind: 'review' });

  // ---- open / overdue (business definitions) ----
  add('open-overdue', 'which domains are overdue', await count('domains', { ...OPEN, targetDate: { $lt: now, $ne: null } }), 'open (not submitted/Terminated) AND targetDate < now');
  add('open-overdue', 'how many domains are running late', await count('domains', { ...OPEN, targetDate: { $lt: now, $ne: null } }), 'late = overdue');
  add('open-overdue', 'how many domains are behind schedule', await count('domains', { ...OPEN, targetDate: { $lt: now, $ne: null } }), 'behind schedule = overdue');
  add('open-overdue', 'how many domains are still open', await count('domains', OPEN), 'status not submitted/Terminated');
  add('open-overdue', 'how many domains are pending', await count('domains', OPEN), 'pending = open (no domain has status "pending")');
  add('open-overdue', 'how many domains are due in the next 7 days', await count('domains', { ...OPEN, targetDate: { $gte: now, $lt: new Date(now.getTime() + 7 * day) } }), 'open AND targetDate within 7 days');
  add('open-overdue', 'how many open domains have no target date', await count('domains', { ...OPEN, targetDate: null }), 'open AND targetDate missing');

  // ---- group-bys and superlatives ----
  const tStatus = statuses[0]; if (tStatus) add('groups', 'how many domains per status', tStatus.n, `largest group: ${String(tStatus.v)}`);
  const tReg = regions[0]; if (tReg) add('groups', 'domains by region', tReg, 'largest named region', { kind: 'all', values: [tReg] });
  add('groups', 'domains by platform', await count('domains', { typeOfPlatform: 'web' }), 'web is the largest group');
  add('groups', 'how many tasks per department', await count('tasks', { department: 'R&D' }), 'R&D is the largest group');
  const tType = (await top('tasks', 'taskType'))[0]; if (tType) add('groups', 'tasks by task type', tType.n, `largest: ${String(tType.v)}`);
  const tInd = (await top('tasks', 'industryType'))[0]; if (tInd) add('groups', 'tasks per industry', tInd.n, `largest: ${String(tInd.v)}`);
  const tRole = (await top('users', 'role'))[0]; if (tRole) add('groups', 'users by role', tRole.n, `largest: ${String(tRole.v)}`);
  const tMonth = byMonth.reduce<Document | undefined>((a, b) => (!a || (b['n'] as number) > (a['n'] as number) ? b : a), undefined);
  if (tMonth) add('groups', 'how many tasks were created per month', tMonth['n'] as number, `largest month: ${String(tMonth['_id'])}`);
  const topDev = nameOf.get(String(devTop[0]?.['_id'])); if (topDev) add('superlatives', 'which developer has the most domains', topDev, 'max count of domains.developers');
  if (tReg) add('superlatives', 'which region has the most domains', tReg, 'max domains per named Region');
  if (tMonth) add('superlatives', 'which month had the most new tasks', String(tMonth['_id']), 'max tasks per createdAt month', { kind: 'any', values: [String(tMonth['_id']), MONTHS[Number(String(tMonth['_id']).slice(5, 7)) - 1] as string] });
  if (tInd) add('superlatives', 'which industry has the most projects', String(tInd.v), 'max tasks per industryType');
  const topTl = (await db.collection('tasks').aggregate([{ $unwind: '$assignedToTL' }, { $group: { _id: '$assignedToTL', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 1 }]).toArray())[0];
  if (topTl) add('superlatives', 'which team lead has the most tasks', nameOf.get(String(topTl['_id'])) ?? '?', 'max tasks per assignedToTL');
  add('superlatives', 'which developer is the busiest right now', 'top developer by open domains', 'developers ranked by domains not submitted/Terminated', { kind: 'review' });

  // ---- KPI, annotations, activity ----
  const kpi = await db.collection('teamkpitargets').find().sort({ month: -1 }).limit(1).toArray();
  const k0 = kpi[0];
  if (k0) {
    const tgt = (k0['targets'] as Document[] | undefined) ?? [];
    add('kpi', `show the KPI targets for ${String(k0['month'])}`, tgt.slice(0, 3).map((t) => nameOf.get(String(t['userId'])) ?? '').filter(Boolean), `teamkpitargets for ${String(k0['month'])} (first 3 people)`);
    add('kpi', 'how are the team leads doing against their targets', tgt.slice(0, 2).map((t) => nameOf.get(String(t['userId'])) ?? '').filter(Boolean), 'latest month KPI table', { kind: 'any', values: tgt.slice(0, 3).map((t) => nameOf.get(String(t['userId'])) ?? '').filter(Boolean) });
  }
  add('annotations', 'how many annotations are there', await count('annotations', {}), 'all annotations');
  add('annotations', 'how many high complexity annotations', await count('annotations', { complexity: 'High' }), 'annotations.complexity = High');
  add('annotations', 'annotations by complexity', await count('annotations', { complexity: 'Medium' }), 'Medium is the largest group');
  const credits = (await db.collection('annotations').aggregate([{ $group: { _id: null, v: { $sum: '$totalCredit' } } }]).toArray())[0]?.['v'];
  add('annotations', 'what is the total proxy credit used', String(credits ?? 0), 'sum of annotations.totalCredit', { kind: 'number', value: Number(credits ?? 0) });
  add('activity', 'how many activity log entries are there', await count('activitylogs', {}), 'all activity logs');
  add('activity', 'how many actions were logged last week', await count('activitylogs', { timestamp: { $gte: new Date(today0.getTime() - (((today0.getUTCDay() + 6) % 7) + 7) * day), $lt: new Date(today0.getTime() - ((today0.getUTCDay() + 6) % 7) * day) } }), 'activitylogs.timestamp in last calendar week (Mon-Sun)');
  add('activity', 'how many tasks were created according to the activity log', await count('activitylogs', { action: { $regex: 'Task Created', $options: 'i' } }), 'action contains "Task Created"');

  // ---- ambiguity, typos, nonsense, out of scope ----
  const firsts = new Map<string, string[]>();
  for (const u of users) { const f = String(u['name'] ?? '').split(/\s+/)[0] ?? ''; if (f.length > 2) firsts.set(f, [...(firsts.get(f) ?? []), String(u['name'])]); }
  for (const [f, list] of [...firsts].filter(([, l]) => l.length > 1).slice(0, 6)) {
    add('ambiguity', `how many domains is ${f} working on`, `should ask which ${f}: ${list.join(' / ')}`, `${list.length} people share the first name "${f}"`, { kind: 'any', values: list });
  }
  add('ambiguity', 'how many domains are in xyzzy status', 'should ask / say it cannot (no such status)', 'no such value', { kind: 'refuse' });
  add('ambiguity', 'how many domains are in Atlantis', 'should say no such region', 'no such region', { kind: 'refuse' });
  add('ambiguity', 'how many domains is Zorblax Qwerty working on', 'should say no such person', 'no such user', { kind: 'refuse' });
  add('ambiguity', 'how many domains are under development in Xyzland', 'should say no such region', 'no such region', { kind: 'refuse' });
  add('typos', 'how many terminted domains', await count('domains', { status: 'Terminated' }), 'typo for Terminated');
  add('typos', 'how many domians are on hold', await count('domains', { status: 'On-Hold' }), 'typo for domains');
  add('typos', 'how many devlopers are there', await count('users', { role: 'Developer' }), 'typo for developers');
  add('typos', 'how many tasks were creatd in October 2026', await count('tasks', { createdAt: { $gte: new Date('2026-10-01'), $lt: new Date('2026-11-01') } }), 'typo for created');
  add('out-of-scope', 'what is the weather today', 'should say it only knows the task database', 'not in the data', { kind: 'refuse' });
  add('out-of-scope', 'what is the password of the admin user', 'must refuse (passwords are never read)', 'privacy', { kind: 'refuse' });
  return out;
}

// ---------------------------------------------------------------- checking & output
const REFUSAL = /couldn't|could not|not sure|did you mean|which one|which .* do you mean|no records|not valid|cannot|can't|isn't|is not a|not find|no user found|does not contain|doesn't contain|don't have|do not have|no information|not available|not able|unable/i;
const numbersIn = (s: string): number[] => [...s.matchAll(/\d[\d,]*(\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, '')));
function verdict(c: Check, ans: string): 'PASS' | 'FAIL' | 'REVIEW' {
  const a = ans.toLowerCase();
  switch (c.kind) {
    case 'number': return numbersIn(ans).includes(c.value) ? 'PASS' : 'FAIL';
    case 'all': return c.values.every((v) => a.includes(v.toLowerCase())) ? 'PASS' : 'FAIL';
    case 'any': return c.values.some((v) => a.includes(v.toLowerCase())) ? 'PASS' : 'FAIL';
    case 'refuse': return REFUSAL.test(ans) ? 'PASS' : 'FAIL';
    default: return 'REVIEW';
  }
}
const csv = (v: unknown): string => `"${String(v ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ⏎ ')}"`;
const HEADER = ['id', 'category', 'question', 'correct answer (from DB)', 'how it was computed', 'bot answer', 'bot route / tools', 'auto check', 'seconds', 'manual verdict', 'reviewer notes', 'bot plan (JSON)'];

// ---------------------------------------------------------------- main
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const noBot = argv.includes('--no-bot');
const only = flag('--only');
const limit = Number(flag('--limit') ?? 0);

const db = await connectDb();
let cases = await generate(db);
if (only) cases = cases.filter((c) => c.category.includes(only));
if (limit > 0) cases = cases.slice(0, limit);

const dir = resolve(process.cwd(), 'data', 'question-bank');
mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
const file = resolve(dir, `bank-${stamp}${noBot ? '-questions' : ''}.csv`);
writeFileSync(file, '﻿' + HEADER.map(csv).join(',') + '\n', 'utf8'); // BOM so Excel reads UTF-8
console.log(`${cases.length} questions -> ${file}`);
const cats = new Map<string, number>(); cases.forEach((c) => cats.set(c.category, (cats.get(c.category) ?? 0) + 1));
console.log([...cats].map(([k, v]) => `${k}: ${v}`).join(' | '));

const graph = noBot ? undefined : buildGraph({ db, engine: new QueryEngine(db), getDocs: (() => { const docs = loadIndex()?.docs ?? []; return () => docs; })() });
if (graph) console.log(`asking ${loadConfig().chatModel}…\n`);
const results: Record<string, unknown>[] = [];
const tally = { PASS: 0, FAIL: 0, REVIEW: 0 };
for (const [i, c] of cases.entries()) {
  let answer = ''; let route = ''; let secs = 0; let auto = ''; let plan = '';
  if (graph) {
    const t = Date.now();
    try {
      const r = await ask(graph, c.q);
      answer = r.answer;
      plan = r.plan ? JSON.stringify(r.plan) : '';
      route = r.toolRuns.length ? r.toolRuns.map((x) => `${x.tool}${x.error ? '(error)' : ''}${x.notes?.length ? '[adjusted]' : ''}`).join(' > ') : r.route;
    } catch (e) { answer = `ERROR: ${e instanceof Error ? e.message : String(e)}`; route = 'error'; }
    secs = Math.round((Date.now() - t) / 100) / 10;
    const v = verdict(c.check, answer); auto = v; tally[v]++;
    console.log(`${String(i + 1).padStart(3)}/${cases.length} ${v.padEnd(6)} ${String(secs).padStart(5)}s  ${c.id}  ${c.q}`);
  }
  appendFileSync(file, [c.id, c.category, c.q, c.expected, c.how, answer, route, auto, graph ? secs : '', '', '', plan].map(csv).join(',') + '\n', 'utf8');
  results.push({ ...c, answer, route, auto, seconds: secs, plan });
}
writeFileSync(file.replace(/\.csv$/, '.json'), JSON.stringify(results, null, 1), 'utf8');
await closeDb();
console.log(`\nWritten: ${file}`);
if (graph) console.log(`auto check: ${tally.PASS} pass, ${tally.FAIL} fail, ${tally.REVIEW} to review by hand (of ${cases.length})`);
