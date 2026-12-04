/**
 * Truth tests: every metric's count must equal a plain MongoDB query written separately from the catalog, from
 * the dashboard's rule (and every metric must run with every group-by field). Needs MONGO_URI; skipped without it.
 */
import 'dotenv/config';
import type { Db, Document } from 'mongodb';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { closeDb, connectDb } from '../src/db.js';
import { dimsOf, getMetric, METRICS } from '../src/metrics/catalog.js';
import { runMetric } from '../src/metrics/run.js';
import { Refs } from '../src/refs.js';
import type { MetricQuery } from '../src/understand/check.js';
import { live } from './live.js';

const CUR_STATUSES = ['delayed', 'in-progress', 'Under-Development', 'Submitted For QA', 'ReviewPending', 'QA Pass', 'QA Fail', 'QA Doubt', 'QA Running', 'QA Pending', 'QA Reject'];
const FEASIBLE = { status: 'submitted', 'submission.feasible': { $in: [true, 'true'] } };
const T = { $lookup: { from: 'tasks', localField: 'taskId', foreignField: '_id', as: 't' } };
const REOPENED = { $or: [{ status: 'Reopened' }, { reopenedFrom: { $ne: null } }, { 'previousSubmittedInfo.0': { $exists: true } }, { 't.reopenReference.taskId': { $ne: null } }] };

/** Plain-Mongo truth per metric: a filter (counted with countDocuments) or a pipeline ending in {n}. */
const TRUTH: Record<string, { filter?: Document; pipeline?: Document[] }> = {
  total: { filter: {} },
  open: { filter: { status: { $nin: ['submitted', 'Terminated'] } } },
  pending: { filter: { status: 'pending' } },
  in_progress: { filter: { status: 'in-progress' } },
  delayed: { filter: { status: 'delayed' } },
  under_development: { filter: { status: 'Under-Development' } },
  review_pending: { filter: { status: 'ReviewPending' } },
  yet_to_assign: { filter: { status: 'YetToAssign' } },
  in_rnd: { filter: { status: 'in-R&D' } },
  on_hold: { filter: { status: 'On-Hold' } },
  terminated: { filter: { status: 'Terminated' } },
  submitted: { filter: { status: 'submitted' } },
  qa_pass: { filter: { status: 'QA Pass' } },
  qa_fail: { filter: { status: 'QA Fail' } },
  qa_doubt: { filter: { status: 'QA Doubt' } },
  qa_running: { filter: { status: 'QA Running' } },
  qa_pending: { filter: { status: 'QA Pending' } },
  qa_reject: { filter: { status: 'QA Reject' } },
  submitted_for_qa: { filter: { status: 'Submitted For QA' } },
  assigned_qa: { filter: { status: 'Assigned' } },
  revised_file: { filter: { status: 'Revised File' } },
  in_qa_now: { filter: { status: { $in: ['QA Pending', 'Submitted For QA', 'Assigned', 'QA Running', 'Revised File', 'QA Doubt', 'QA Fail', 'QA Reject'] } } },
  rejected: { filter: { status: 'Rejected' } },
  currently_delayed: { filter: { status: { $in: CUR_STATUSES }, $or: [{ status: 'delayed' }, { delayedCount: { $gte: 1 } }, { targetDate: { $lt: new Date() } }] } },
  submitted_delayed: { filter: { status: 'submitted', 'developers.0': { $exists: true }, $or: [{ delayedCount: { $gte: 1 } }, { $expr: { $and: [{ $eq: [{ $type: '$completeDate' }, 'date'] }, { $eq: [{ $type: '$targetDate' }, 'date'] }, { $gt: ['$completeDate', '$targetDate'] }] } }] } },
  submitted_on_time: { filter: { status: 'submitted', delayedCount: 0, $or: [{ targetDate: null }, { $expr: { $lte: ['$completeDate', '$targetDate'] } }] } },
  completed_after_target: { filter: { completeDate: { $type: 'date' }, targetDate: { $type: 'date' }, $expr: { $gt: ['$completeDate', '$targetDate'] } } },
  reopened: { pipeline: [T, { $match: { status: { $in: ['Reopened', 'YetToAssign', 'pending', 'in-progress', 'Under-Development', 'delayed'] }, ...REOPENED } }, { $count: 'n' }] },
  ever_reopened: { pipeline: [T, { $match: REOPENED }, { $count: 'n' }] },
  escalated: { pipeline: [T, { $unwind: '$t' }, { $match: { $expr: { $gt: [{ $size: { $filter: { input: { $ifNull: ['$t.escalations', []] }, as: 'e', cond: { $and: [{ $eq: ['$$e.status', 'Open'] }, { $in: ['$_id', { $ifNull: ['$$e.domainIds', []] }] }] } } } }, 0] } } }, { $count: 'n' }] },
  feasible: { filter: FEASIBLE },
  not_feasible: { filter: { status: 'submitted', 'submission.feasible': { $nin: [true, 'true'] }, 'submission.partialFeasible': { $nin: [true, 'true'] } } },
  partially_feasible: { filter: { status: 'submitted', 'submission.feasible': { $nin: [true, 'true'] }, 'submission.partialFeasible': { $in: [true, 'true'] } } },
  no_sales_outcome: { filter: { ...FEASIBLE, salesOutcome: null } },
  project_posted: { filter: { ...FEASIBLE, postedToClient: true } },
  pending_post_to_client: { filter: { ...FEASIBLE, postedToClient: { $ne: true } } },
  unassigned_dev: { filter: { status: { $nin: ['submitted', 'Terminated'] }, 'developers.0': { $exists: false } } },
  qa_skipped: { filter: { qaSkipped: true } },
  extended_target_date: { filter: { oldTargetDate: { $ne: null } } },
  domain_rejections: { filter: { rejectDomainCount: { $gt: 0 } } },
  developer_work_time: { pipeline: [{ $unwind: '$developerWork' }, { $count: 'n' }] },
  tasks: { filter: {} },
  tasks_completed: { filter: { completeDate: { $ne: null } } },
  tasks_not_completed: { filter: { completeDate: null } },
  unassigned_tl: { filter: { 'assignedToTL.0': { $exists: false } } },
  pending_tl_approval: { filter: { tlApproved: { $ne: true } } },
  pending_manager_approval: { filter: { tlApproved: true, managerApproved: { $ne: true } } },
  reopened_tasks: { filter: { $or: [{ reopenCount: { $gt: 0 } }, { 'reopenReference.taskId': { $ne: null } }] } },
  open_escalations: { pipeline: [{ $unwind: '$escalations' }, { $match: { 'escalations.status': 'Open' } }, { $count: 'n' }] },
  resolved_escalations: { pipeline: [{ $unwind: '$escalations' }, { $match: { 'escalations.status': 'Resolved' } }, { $count: 'n' }] },
  all_escalations: { pipeline: [{ $unwind: '$escalations' }, { $count: 'n' }] },
  people: { filter: {} },
  qa_records: { filter: {} },
  qa_rounds: { pipeline: [
    { $lookup: { from: 'domains', let: { rid: '$_id' }, pipeline: [{ $match: { $expr: { $or: [{ $eq: ['$qaData', '$$rid'] }, { $in: ['$$rid', { $ifNull: ['$qaDataHistory', []] }] }] } } }], as: 'd' } },
    { $unwind: '$d' }, { $match: { $or: [{ 'd.qaData': { $ne: null } }, { 'd.completeDate': null }] } },
    { $match: { $nor: [{ 'd.status': 'Terminated', qaOutcome: { $nin: ['QA Pass', 'QA Fail', 'QA Doubt', 'QA Reject'] } }] } }, { $count: 'n' }] },
  qa_errors: { pipeline: [{ $unwind: '$qaErrors' }, { $count: 'n' }] },
  qa_doubts: { pipeline: [{ $unwind: '$qaDoubts' }, { $count: 'n' }] },
  qa_time_logs: { pipeline: [{ $unwind: '$timeLogs' }, { $count: 'n' }] },
  performance_report: { pipeline: [{ $match: { 'developers.0': { $exists: true } } }, { $group: { _id: null, n: { $sum: { $size: '$developers' } } } }] },
  developer_summary: { pipeline: [{ $group: { _id: null, n: { $sum: { $size: { $ifNull: ['$developers', []] } } } } }] },
  kpi_submitted: { pipeline: [{ $match: { status: 'submitted' } }, T, { $match: { 't.department': 'R&D' } }, { $count: 'n' }] },
  pocs: { filter: {} },
  annotations: { filter: {} },
  activity_logs: { filter: {} },
  team_kpi_targets: { pipeline: [{ $unwind: '$targets' }, { $count: 'n' }] },
  kpi_snapshots: { filter: {} },
};

const hasDb = Boolean(process.env['MONGO_URI']);
let db: Db;
let refs: Refs;
const query = (id: string, extra: Partial<MetricQuery> = {}): MetricQuery => ({ metric: getMetric(id)!, filters: [], show: 'count', limit: 0, notes: [], ...extra });

describe('metric truths (MongoDB)', { skip: !hasDb && 'MONGO_URI is not set' }, () => {
  before(async () => { db = await connectDb(); refs = new Refs(db); });
  after(async () => { await closeDb(); });

  it('every metric has a truth', () => {
    assert.deepEqual(METRICS.map((m) => m.id).filter((id) => !TRUTH[id]), []);
  });

  for (const id of METRICS.map((m) => m.id)) it(`${id} matches plain MongoDB`, async () => {
    const m = getMetric(id)!;
    const t = TRUTH[id]!;
    const coll = db.collection(m.collection);
    const clause = await refs.liveClause(m.collection);
    const want = t.filter
      ? await coll.countDocuments(await live(refs, m.collection, t.filter))
      : Number((await coll.aggregate([...(clause ? [{ $match: clause }] : []), ...(t.pipeline ?? [])]).toArray())[0]?.['n'] ?? 0);
    const { result } = await runMetric(db, refs, query(id));
    assert.equal(result.kind === 'count' ? result.rows : -1, want);
  });

  for (const id of METRICS.map((m) => m.id)) it(`${id} runs grouped by each of its fields`, async () => {
    const m = getMetric(id)!;
    await Promise.all(Object.entries(dimsOf(m)).map(async ([dimId, dim]) => {
      const { result } = await runMetric(db, refs, query(id, { groupBy: { id: dimId, dim }, limit: 3 }));
      assert.equal(result.kind, 'groups', `${id} by ${dimId}`);
    }));
  });
});
