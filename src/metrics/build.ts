/**
 * Builds the MongoDB pipeline for a checked form. Pure: no database access, so every shape is unit-tested.
 *
 *   [live records] [join the domain's task, if anything reads _task.*] [metric stages] [filters] [period]
 *   then one of:  count  -> one $group with the row count, distinct tasks and the metric's measures
 *                 group  -> the same per value of the group-by field, largest first
 *                 list   -> the rows themselves (readable fields only)
 */
import type { Document } from 'mongodb';
import type { MetricQuery } from '../understand/check.js';
import type { Metric } from './types.js';

export const LIST_MAX = 300;
const GROUP_MAX = 100;

const JOIN_TASK: Document[] = [
  { $lookup: { from: 'tasks', localField: 'taskId', foreignField: '_id', as: '_task' } },
  { $unwind: { path: '$_task', preserveNullAndEmptyArrays: true } },
];

/** Field whose distinct values are reported next to the row count ("12 domains across 9 tasks"). */
export function distinctOf(m: Metric): { path: string; label: string } | undefined {
  if (m.collection === 'domains') return { path: '$taskId', label: 'tasks' };
  if (m.collection === 'tasks' && m.unit === 'escalations') return { path: '$_id', label: 'tasks' };
  return undefined;
}

/** Readable fields for listed rows, per collection. */
const LIST_FIELDS: Record<string, Document> = {
  domains: { _id: 0, name: 1, taskId: 1, status: 1, developers: 1, targetDate: 1, completeDate: 1 },
  tasks: { _id: 0, projectCode: 1, title: 1, department: 1, taskType: 1, taskAssignedDate: 1, completeDate: 1 },
  escalations: { _id: 0, projectCode: 1, 'escalations.title': 1, 'escalations.status': 1, 'escalations.raisedBy': 1, 'escalations.raisedAt': 1 },
  users: { _id: 0, name: 1, role: 1, designation: 1, reportingTo: 1, isActive: 1 },
  qadatas: { _id: 0, domainId: 1, qaOutcome: 1, assignedTo: 1, round: 1, submittedAt: 1 },
  qa_rounds: { _id: 0, domainId: 1, qaResult: 1, qaOutcome: 1, assignedTo: 1, round: 1, submittedAt: 1 },
};

function readsTask(q: MetricQuery): boolean {
  if (q.metric.collection !== 'domains') return false;
  return Boolean(q.metric.needsTask)
    || q.filters.some((f) => f.path.startsWith('_task.'))
    || Boolean(q.groupBy?.dim.path.startsWith('_task.'))
    || Boolean(q.period?.field.path.startsWith('_task.'));
}

/** Everything before the final count / group / list. */
export function baseStages(q: MetricQuery, live: Document | undefined): Document[] {
  const stages: Document[] = [];
  if (live) stages.push({ $match: live });
  if (readsTask(q)) stages.push(...JOIN_TASK);
  stages.push(...q.metric.stages);
  const match: Document = {};
  for (const f of q.filters) match[f.path] = f.values.length === 1 ? f.values[0] : { $in: f.values };
  if (q.period) match[q.period.field.path] = { $gte: q.period.range.start, $lt: q.period.range.end };
  if (Object.keys(match).length) stages.push({ $match: match });
  return stages;
}

function accumulators(m: Metric): Document {
  const acc: Document = { rows: { $sum: 1 } };
  const d = distinctOf(m);
  if (d) acc['distinct'] = { $addToSet: d.path };
  for (const ms of m.measures ?? []) acc[ms.id] = { $sum: { $cond: [ms.when, 1, 0] } };
  return acc;
}

/** One pipeline that answers the form. */
export function buildPipeline(q: MetricQuery, live: Document | undefined): Document[] {
  const stages = baseStages(q, live);
  const m = q.metric;
  const finalize: Document = { $addFields: { distinct: { $size: { $ifNull: ['$distinct', []] } } } };
  if (q.groupBy) {
    const path = `$${q.groupBy.dim.path}`;
    if (q.groupBy.dim.array) stages.push({ $unwind: { path, preserveNullAndEmptyArrays: true } });
    stages.push({ $group: { _id: path, ...accumulators(m) } }, finalize, { $sort: { rows: -1, _id: 1 } }, { $limit: q.limit || GROUP_MAX });
    return stages;
  }
  if (q.show === 'list') {
    const key = m.id === 'qa_rounds' ? 'qa_rounds' : m.unit === 'escalations' ? 'escalations' : m.collection;
    const sort: Document = m.collection === 'domains' ? { targetDate: 1, _id: 1 } : { _id: 1 };
    stages.push({ $sort: sort }, { $limit: Math.min(q.limit || LIST_MAX, LIST_MAX) }, { $project: LIST_FIELDS[key] as Document });
    return stages;
  }
  stages.push({ $group: { _id: null, ...accumulators(m) } }, finalize);
  return stages;
}
