/**
 * Page parity: for every dashboard page, the bot's per-status counts (page + metric "total" grouped by status) must
 * equal the counts from the dashboard's own pipeline, copied from its backend controller (Admin view, no filters).
 * If a page rule changes on either side, this fails. Needs MONGO_URI; skipped without it.
 *
 * When the dashboard changes a page, copy its new pipeline here AND its rule into src/metrics/pages.ts.
 */
import 'dotenv/config';
import type { Db, Document } from 'mongodb';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { closeDb, connectDb } from '../src/db.js';
import { DIMENSIONS } from '../src/metrics/dimensions.js';
import { getMetric, getPage, PAGE_IDS } from '../src/metrics/catalog.js';
import { runMetric } from '../src/metrics/run.js';
import { Refs } from '../src/refs.js';

const joinTask: Document[] = [{ $lookup: { from: 'tasks', localField: 'taskId', foreignField: '_id', as: 'task' } }, { $unwind: '$task' }];
const feasibleNo = { $nin: [true, 'true'] };
const feasibleYes = { $in: [true, 'true'] };

/** The dashboard's pipelines, verbatim apart from the final per-status $group. */
const DASHBOARD: Record<string, Document[]> = {
  // taskController.getTaskPageStats (Admin: no role match)
  task: [...joinTask],
  // feasibleController.getRDTaskPageStats
  rnd: [...joinTask, { $match: { $or: [{ 'task.taskType': 'R&D' }, { status: 'in-R&D' }, { inRDCount: { $gt: 0 } }] } }],
  // feasibleController.getRDSubmittedDomainsByDeveloper (isRDDeveloper = false)
  rnd_submitted: [{ $match: { status: 'submitted' } }, ...joinTask, { $match: { $or: [{ 'task.taskType': 'R&D' }, { inRDCount: { $gt: 0 } }] } }],
  // salesOutcomeController FEASIBLE_SUBMITTED_MATCH + taskJoinStages
  feasible: [{ $match: { status: 'submitted', 'submission.feasible': feasibleYes } }, ...joinTask],
  // feasibleController.getNotFeasibleTasks (partial = false / true)
  not_feasible: [{ $match: { status: { $in: ['submitted'] }, 'submission.feasible': feasibleNo, 'submission.partialFeasible': feasibleNo } }, ...joinTask],
  partial_feasible: [{ $match: { status: { $in: ['submitted'] }, 'submission.feasible': feasibleNo, 'submission.partialFeasible': feasibleYes } }, ...joinTask],
};

const hasDb = Boolean(process.env['MONGO_URI']);
let db: Db;
let refs: Refs;

const asMap = (rows: { label: string; rows: number }[]): Record<string, number> =>
  Object.fromEntries(rows.filter((r) => r.rows > 0).map((r) => [r.label, r.rows]).sort(([a], [b]) => String(a).localeCompare(String(b))));

describe('dashboard page parity (MongoDB)', { skip: !hasDb && 'MONGO_URI is not set' }, () => {
  before(async () => { db = await connectDb(); refs = new Refs(db); });
  after(async () => { await closeDb(); });

  it('every page has a dashboard pipeline here', () => {
    assert.deepEqual(PAGE_IDS.filter((id) => !DASHBOARD[id]), []);
  });

  for (const id of PAGE_IDS) it(`${id}: bot status counts equal the dashboard's`, async () => {
    const pipeline = DASHBOARD[id]!;
    const docs = await db.collection('domains').aggregate([...pipeline, { $group: { _id: '$status', n: { $sum: 1 } } }]).toArray();
    const want = asMap(docs.map((d) => ({ label: String(d['_id'] ?? '(none)'), rows: Number(d['n']) })));
    const { result } = await runMetric(db, refs, {
      metric: getMetric('total')!, page: getPage(id)!, filters: [], show: 'count', limit: 0, notes: [],
      groupBy: { id: 'status', dim: DIMENSIONS.domains['status']! },
    });
    assert.equal(result.kind, 'groups');
    const got = asMap(result.kind === 'groups' ? result.groups : []);
    assert.deepEqual(got, want);
  });
});
