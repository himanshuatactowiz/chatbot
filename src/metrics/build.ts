/**
 * Builds the MongoDB pipeline for a checked form. Pure: no database access, so every shape is unit-tested.
 *
 *   [live records] [join the domain's task, if anything reads _task.*] [computed fields the question uses]
 *   [metric stages] [filters] [period]
 *   then one of:  count  -> one $group with the row count, distinct tasks and the metric's measures
 *                 group  -> the same per value of the group-by field, largest first
 *                 list   -> the rows themselves (readable fields only)
 */
import type { Document } from 'mongodb';
import type { MetricQuery } from '../understand/check.js';
import { DATE_FIELDS } from './dimensions.js';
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
  if (m.collection === 'qadatas' && (m.unit === 'QA errors' || m.unit === 'QA doubts' || m.unit === 'QA sessions')) return { path: '$domainId', label: 'domains' };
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
  qa_errors: { _id: 0, domainId: 1, 'qaErrors.headerName': 1, 'qaErrors.errorType': 1, 'qaErrors.devStatus': 1, 'qaErrors.errorStatus': 1, 'qaErrors.createdAt': 1 },
  qa_doubts: { _id: 0, domainId: 1, 'qaDoubts.headerName': 1, 'qaDoubts.doubtStatus': 1, 'qaDoubts.assignees': 1, 'qaDoubts.createdAt': 1 },
  qa_time_logs: { _id: 0, domainId: 1, 'timeLogs.qaPersonName': 1, 'timeLogs.durationMs': 1, 'timeLogs.startedAt': 1 },
  developer_work_time: { _id: 0, name: 1, taskId: 1, 'developerWork.developerId': 1, 'developerWork.status': 1, 'developerWork.totalTimeMs': 1 },
  pocs: { _id: 0, ProjectCode: 1, projectName: 1, Industry: 1, OutputFormat: 1, OutputDeliveryMode: 1, Frequency: 1, date: 1 },
  annotations: { _id: 0, domainName: 1, region: 1, complexity: 1, version: 1, assignDate: 1, completeDate: 1 },
  activitylogs: { _id: 0, taskId: 1, domainName: 1, action: 1, changedBy: 1, role: 1, timestamp: 1 },
  teamkpitargets: { _id: 0, month: 1, 'targets.userId': 1, 'targets.taskTarget': 1 },
  kpisnapshots: { _id: 0, year: 1, month: 1, totalEligibleDevs: 1, snapshotDate: 1 },
};

/** Computed fields (dimensions.ts) the question filters or groups on, once each, in the order first used. */
function computedUsed(q: MetricQuery): { path: string; compute: Document[]; needsTask?: boolean | undefined }[] {
  const all = [
    ...q.filters.map((f) => ({ path: f.path, compute: f.compute, needsTask: f.needsTask })),
    ...[q.groupBy, ...(q.groupByExtra ?? [])].map((g) => (g ? { path: g.dim.path, compute: g.dim.compute, needsTask: g.dim.needsTask } : undefined)),
  ];
  const out: { path: string; compute: Document[]; needsTask?: boolean | undefined }[] = [];
  for (const c of all) if (c?.compute && !out.some((o) => o.path === c.path)) out.push({ path: c.path, compute: c.compute, needsTask: c.needsTask });
  return out;
}

function readsTask(q: MetricQuery): boolean {
  if (q.metric.collection !== 'domains') return false;
  return Boolean(q.metric.needsTask)
    || computedUsed(q).some((c) => c.needsTask)
    || q.filters.some((f) => f.path.startsWith('_task.'))
    || Boolean(q.groupBy?.dim.path.startsWith('_task.'))
    || Boolean(q.groupByExtra?.some((g) => g.dim.path.startsWith('_task.')))
    || Boolean(q.aggregates?.some((a) => a.path.startsWith('_task.')))
    || Boolean(q.period?.field.path.startsWith('_task.'));
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function filterCondition(f: MetricQuery['filters'][number]): unknown {
  const op = f.op ?? 'eq';
  switch (op) {
    case 'ne': return f.values.length === 1 ? { $ne: f.values[0] } : { $nin: f.values };
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': return { [`$${op}`]: f.values[0] };
    case 'exists': return f.values[0] ? { $ne: null } : null;
    case 'contains': return { $regex: escapeRegex(String(f.values[0])), $options: 'i' };
    default: return f.values.length === 1 ? f.values[0] : { $in: f.values };
  }
}

/** Everything before the final count / group / list. */
export function baseStages(q: MetricQuery, live: Document | undefined): Document[] {
  const stages: Document[] = [];
  if (live) stages.push({ $match: live });
  if (readsTask(q)) stages.push(...JOIN_TASK);
  for (const c of computedUsed(q)) stages.push(...c.compute);
  stages.push(...q.metric.stages);
  const clauses: Document[] = [];
  for (const f of q.filters) clauses.push({ [f.path]: filterCondition(f) });
  if (q.period) clauses.push({ [q.period.field.path]: { $gte: q.period.range.start, $lt: q.period.range.end } });
  if (clauses.length === 1) stages.push({ $match: clauses[0]! });
  else if (clauses.length > 1) {
    // Merge distinct paths into one $match; keep $and only if the same path appears twice (e.g. eq + ne or gt + lt).
    const merged: Document = {};
    let conflict = false;
    for (const c of clauses) {
      const [k, v] = Object.entries(c)[0]!;
      if (k in merged) { conflict = true; break; }
      merged[k] = v;
    }
    stages.push({ $match: conflict ? { $and: clauses } : merged });
  }
  return stages;
}

function accumulators(q: MetricQuery): Document {
  const acc: Document = { rows: { $sum: 1 } };
  const d = distinctOf(q.metric);
  if (d) acc['distinct'] = { $addToSet: d.path };
  for (const ms of q.metric.measures ?? []) {
    if (ms.kind === 'sum') acc[ms.id] = { $sum: ms.expr ?? 0 };
    else if (ms.kind === 'avg') acc[ms.id] = { $avg: ms.expr ?? 0 };
    else acc[ms.id] = { $sum: { $cond: [ms.when ?? false, 1, 0] } };
  }
  for (const a of q.aggregates ?? []) {
    acc[a.id] = { [`$${a.fn}`]: `$${a.path}` };
  }
  return acc;
}

const DATE_FORMAT: Record<'day' | 'week' | 'month' | 'year', string> = {
  day: '%Y-%m-%d',
  week: '%G-W%V',
  month: '%Y-%m',
  year: '%Y',
};

function listKey(m: Metric): string {
  if (m.id in LIST_FIELDS) return m.id;
  if (m.unit === 'escalations') return 'escalations';
  return m.collection;
}

/** One pipeline that answers the form. */
export function buildPipeline(q: MetricQuery, live: Document | undefined): Document[] {
  const stages = baseStages(q, live);
  const m = q.metric;
  const finalize: Document = { $addFields: { distinct: { $size: { $ifNull: ['$distinct', []] } } } };
  const allDims = [...(q.groupBy ? [q.groupBy] : []), ...(q.groupByExtra ?? [])];

  if (allDims.length || q.timeBucket) {
    for (const g of allDims) {
      if (g.dim.array) stages.push({ $unwind: { path: `$${g.dim.path}`, preserveNullAndEmptyArrays: true } });
    }
    if (q.timeBucket) stages.push({ $match: { [q.timeBucket.field.path]: { $type: 'date' } } });

    const timeExpr = q.timeBucket
      ? { $dateToString: { format: DATE_FORMAT[q.timeBucket.unit], date: `$${q.timeBucket.field.path}` } }
      : undefined;

    let groupId: unknown;
    if (allDims.length === 1 && !timeExpr) {
      groupId = `$${allDims[0]!.dim.path}`;
    } else if (!allDims.length && timeExpr) {
      groupId = timeExpr;
    } else {
      const obj: Document = {};
      if (timeExpr) obj['_time'] = timeExpr;
      for (const g of allDims) obj[g.id] = `$${g.dim.path}`;
      groupId = obj;
    }

    stages.push({ $group: { _id: groupId, ...accumulators(q) } }, finalize);

    const needsRate = Boolean(m.rate) && (q.sortBy === 'rate' || q.sortBy === 'rate_asc' || Boolean(q.having?.some((h) => h.field === '_rate')));
    if (needsRate && m.rate) {
      stages.push({ $addFields: { _rate: { $cond: [{ $gt: ['$rows', 0] }, { $divide: [`$${m.rate.measure}`, '$rows'] }, 0] } } });
    }

    if (q.having?.length) {
      const hMatch: Document = {};
      for (const h of q.having) {
        hMatch[h.field] = h.op === 'eq' ? h.value : { [`$${h.op}`]: h.value };
      }
      stages.push({ $match: hMatch });
    }

    if (!allDims.length && timeExpr && !q.sortBy) {
      stages.push({ $sort: { _id: 1 } });
    } else if (q.sortBy === 'rate' && m.rate) {
      stages.push({ $sort: { _rate: -1, rows: -1, _id: 1 } });
    } else if (q.sortBy === 'rate_asc' && m.rate) {
      stages.push({ $sort: { _rate: 1, rows: 1, _id: 1 } });
    } else if (q.sortBy === 'count_asc') {
      stages.push({ $sort: { rows: 1, _id: 1 } });
    } else {
      stages.push({ $sort: { rows: -1, _id: 1 } });
    }

    if (!q.includeZero) stages.push({ $limit: q.limit || GROUP_MAX });
    return stages;
  }

  if (q.show === 'list') {
    const key = listKey(m);
    const defaultDate = q.period?.field.path ?? DATE_FIELDS[m.collection][m.defaultDate]?.path ?? '_id';
    const sort: Document = q.sortBy === 'date_desc'
      ? (defaultDate === '_id' ? { _id: -1 } : { [defaultDate]: -1, _id: -1 })
      : q.sortBy === 'date_asc'
        ? (defaultDate === '_id' ? { _id: 1 } : { [defaultDate]: 1, _id: 1 })
        : m.collection === 'domains'
          ? { targetDate: 1, _id: 1 }
          : { _id: 1 };
    stages.push({ $sort: sort }, { $limit: Math.min(q.limit || LIST_MAX, LIST_MAX) }, { $project: LIST_FIELDS[key] as Document });
    return stages;
  }
  stages.push({ $group: { _id: null, ...accumulators(q) } }, finalize);
  return stages;
}
