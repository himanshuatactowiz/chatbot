/**
 * Rule parity: the business rules in src/metrics/dimensions.ts, used as ordinary filters, must give the same per-status
 * counts as the dashboard's own pipelines, copied from its backend controllers (Admin view, no filters). If a rule
 * changes on either side, this fails. Also checks the QA filters against plain MongoDB. Needs MONGO_URI; skipped
 * without it.
 *
 * When the dashboard changes one of these rules, copy its new pipeline here AND its rule into src/metrics/dimensions.ts.
 */
import 'dotenv/config';
import type { Db, Document } from 'mongodb';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { closeDb, connectDb } from '../src/db.js';
import { getMetric } from '../src/metrics/catalog.js';
import { DIMENSIONS } from '../src/metrics/dimensions.js';
import { runMetric } from '../src/metrics/run.js';
import { Refs } from '../src/refs.js';
import type { ResolvedFilter } from '../src/understand/check.js';

const joinTask: Document[] = [{ $lookup: { from: 'tasks', localField: 'taskId', foreignField: '_id', as: 'task' } }, { $unwind: '$task' }];
const feasibleNo = { $nin: [true, 'true'] };
const feasibleYes = { $in: [true, 'true'] };

const filter = (dim: string, value: unknown): ResolvedFilter => {
  const d = DIMENSIONS.domains[dim]!;
  return {
    dim, label: d.label, path: d.path, kind: d.kind, values: [value], shown: [String(value)],
    ...(d.compute ? { compute: d.compute } : {}), ...(d.needsTask ? { needsTask: true } : {}),
  };
};

/** The dashboard's pipelines, verbatim apart from the final per-status $group, and the bot's filters for the same set. */
const CASES: { name: string; dashboard: Document[]; filters: ResolvedFilter[] }[] = [
  // taskController.getTaskPageStats (Admin: no role match): every domain of an existing task
  { name: 'all domains', dashboard: [...joinTask], filters: [] },
  // feasibleController.getRDTaskPageStats
  { name: 'R&D work', dashboard: [...joinTask, { $match: { $or: [{ 'task.taskType': 'R&D' }, { status: 'in-R&D' }, { inRDCount: { $gt: 0 } }] } }], filters: [filter('rndWork', true)] },
  // feasibleController.getRDSubmittedDomainsByDeveloper (isRDDeveloper = false)
  {
    name: 'submitted R&D work',
    dashboard: [{ $match: { status: 'submitted' } }, ...joinTask, { $match: { $or: [{ 'task.taskType': 'R&D' }, { inRDCount: { $gt: 0 } }] } }],
    filters: [filter('rndWork', true), filter('status', 'submitted')],
  },
  // salesOutcomeController FEASIBLE_SUBMITTED_MATCH + taskJoinStages
  { name: 'feasible', dashboard: [{ $match: { status: 'submitted', 'submission.feasible': feasibleYes } }, ...joinTask], filters: [filter('feasibility', 'Feasible')] },
  // feasibleController.getNotFeasibleTasks (partial = false / true)
  {
    name: 'not feasible',
    dashboard: [{ $match: { status: { $in: ['submitted'] }, 'submission.feasible': feasibleNo, 'submission.partialFeasible': feasibleNo } }, ...joinTask],
    filters: [filter('feasibility', 'Not feasible')],
  },
  {
    name: 'partially feasible',
    dashboard: [{ $match: { status: { $in: ['submitted'] }, 'submission.feasible': feasibleNo, 'submission.partialFeasible': feasibleYes } }, ...joinTask],
    filters: [filter('feasibility', 'Partially feasible')],
  },
  // Went through QA: a current or an earlier QA round
  { name: 'went through QA', dashboard: [...joinTask, { $match: { $or: [{ qaData: { $ne: null } }, { 'qaDataHistory.0': { $exists: true } }] } }], filters: [filter('qaReviewed', true)] },
  // Assigned to QA: the current QA round has a QA person
  {
    name: 'assigned to QA',
    dashboard: [...joinTask, { $lookup: { from: 'qadatas', localField: 'qaData', foreignField: '_id', as: 'qa' } }, { $match: { 'qa.0.assignedTo.0': { $exists: true } } }],
    filters: [filter('qaPersonAssigned', true)],
  },
];

const hasDb = Boolean(process.env['MONGO_URI']);
let db: Db;
let refs: Refs;

const asMap = (rows: { label: string; rows: number }[]): Record<string, number> =>
  Object.fromEntries(rows.filter((r) => r.rows > 0).map((r) => [r.label, r.rows]).sort(([a], [b]) => String(a).localeCompare(String(b))));

describe('rule parity (MongoDB)', { skip: !hasDb && 'MONGO_URI is not set' }, () => {
  before(async () => { db = await connectDb(); refs = new Refs(db); });
  after(async () => { await closeDb(); });

  for (const c of CASES) it(`${c.name}: bot status counts equal the dashboard's`, async () => {
    const docs = await db.collection('domains').aggregate([...c.dashboard, { $group: { _id: '$status', n: { $sum: 1 } } }]).toArray();
    const want = asMap(docs.map((d) => ({ label: String(d['_id'] ?? '(none)'), rows: Number(d['n']) })));
    const { result } = await runMetric(db, refs, {
      metric: getMetric('total')!, filters: c.filters, show: 'count', limit: 0, notes: [],
      groupBy: { id: 'status', dim: DIMENSIONS.domains['status']! },
    });
    assert.equal(result.kind, 'groups');
    assert.deepEqual(asMap(result.kind === 'groups' ? result.groups : []), want);
  });
});
