/**
 * Business rules shared by metrics and filters: which domains count as R&D work, feasible, gone through QA, or
 * assigned to a QA person. Each rule is copied from the dashboard backend (D:/work/ACT-TMS-Dashboard, read-only) and
 * checked against its own pipelines in tests/rules.test.ts. None of them is tied to a screen: any question can
 * combine them with any metric, filter or grouping.
 */
import type { Document } from 'mongodb';

const truthy = (path: string): Document => ({ $in: [{ $ifNull: [path, null] }, [true, 'true']] });

/** Submitted domains whose submission says feasible (salesOutcomeController FEASIBLE_SUBMITTED_MATCH). */
export const FEASIBLE_MATCH: Document = { status: 'submitted', 'submission.feasible': { $in: [true, 'true'] } };
/** Submitted, not feasible, partially feasible or not (feasibleController.getNotFeasibleTasks + partialFeasibleMatch). */
const notFeasible = (partial: boolean): Document => ({
  status: 'submitted',
  'submission.feasible': { $nin: [true, 'true'] },
  'submission.partialFeasible': partial ? { $in: [true, 'true'] } : { $nin: [true, 'true'] },
});
export const NOT_FEASIBLE_MATCH = notFeasible(false);
export const PARTIAL_FEASIBLE_MATCH = notFeasible(true);

/** R&D work: a domain of an R&D task, in status in-R&D, or moved to R&D at some point (getRDTaskPageStats). Reads _task. */
export const RND_WORK_STAGES: Document[] = [{ $addFields: { _rndWork: { $or: [
  { $eq: ['$_task.taskType', 'R&D'] },
  { $eq: ['$status', 'in-R&D'] },
  { $gt: [{ $ifNull: ['$inRDCount', 0] }, 0] },
] } } }];

/** Feasibility of a submitted domain; null before it is submitted. */
export const FEASIBILITY_VALUES = ['Feasible', 'Not feasible', 'Partially feasible'] as const;
export const FEASIBILITY_STAGES: Document[] = [{ $addFields: { _feasibility: { $cond: [
  { $eq: ['$status', 'submitted'] },
  { $cond: [truthy('$submission.feasible'), 'Feasible', { $cond: [truthy('$submission.partialFeasible'), 'Partially feasible', 'Not feasible'] }] },
  null,
] } } }];

/** Went through QA: the domain has a current QA round or earlier ones (the QA Dashboard's rows link to these). */
export const QA_REVIEWED_STAGES: Document[] = [{ $addFields: { _qaReviewed: { $or: [
  { $ne: [{ $ifNull: ['$qaData', null] }, null] },
  { $gt: [{ $size: { $ifNull: ['$qaDataHistory', []] } }, 0] },
] } } }];

/** Assigned to QA: the domain's current QA round has a QA person. */
export const QA_PERSON_STAGES: Document[] = [
  { $lookup: { from: 'qadatas', localField: 'qaData', foreignField: '_id', as: '_qaNow' } },
  { $addFields: { _qaPersonAssigned: { $let: {
    vars: { a: { $ifNull: [{ $arrayElemAt: ['$_qaNow.assignedTo', 0] }, null] } },
    in: { $cond: [{ $isArray: '$$a' }, { $gt: [{ $size: '$$a' }, 0] }, { $ne: ['$$a', null] }] },
  } } } },
  { $unset: '_qaNow' },
];
