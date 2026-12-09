/** QA dashboard rounds and the per-developer reports (performance report, developer summary, KPI inputs). */
import type { Document } from 'mongodb';
import type { Metric } from './types.js';

const eq = (path: string, v: unknown): Document => ({ $eq: [path, v] });
const submitted = eq('$status', 'submitted');
const lateDates: Document = { $and: [{ $eq: [{ $type: '$completeDate' }, 'date'] }, { $eq: [{ $type: '$targetDate' }, 'date'] }, { $gt: ['$completeDate', '$targetDate'] }] };

/** qaController.getQAStats: one row per QA round linked to a domain as its current or an earlier round. */
const QA_ROUND_STAGES: Document[] = [
  { $lookup: { from: 'domains', let: { rid: '$_id' }, pipeline: [{ $match: { $expr: { $or: [{ $eq: ['$qaData', '$$rid'] }, { $in: ['$$rid', { $ifNull: ['$qaDataHistory', []] }] }] } } }], as: '_domain' } },
  { $unwind: '$_domain' },
  // Earlier rounds of a domain completed without a new round are archived.
  { $match: { $expr: { $or: [{ $ne: [{ $ifNull: ['$_domain.qaData', null] }, null] }, { $eq: [{ $ifNull: ['$_domain.completeDate', null] }, null] }] } } },
  // Terminated domains without a QA verdict are left out.
  { $match: { $expr: { $not: [{ $and: [{ $eq: ['$_domain.status', 'Terminated'] }, { $not: [{ $in: ['$qaOutcome', ['QA Pass', 'QA Fail', 'QA Doubt', 'QA Reject']] }] }] }] } } },
  { $addFields: { qaResult: { $cond: [
    { $eq: ['$_domain.qaData', '$_id'] },
    { $cond: [{ $in: ['$_domain.status', ['QA Pass', 'submitted', 'ReviewPending']] }, 'QA Pass', { $ifNull: ['$qaOutcome', '$_domain.status'] }] },
    { $ifNull: ['$qaOutcome', { $cond: [{ $gt: [{ $size: { $ifNull: ['$assignedTo', []] } }, 0] }, 'QA Pass', 'QA Skipped'] }] },
  ] } } },
];

export const REPORT_METRICS: Metric[] = [
  {
    collection: 'qadatas', id: 'qa_rounds', base: true, label: 'QA dashboard rounds', unit: 'QA rounds', defaultDate: 'submitted',
    aliases: ['qa pass rate', 'pass rate', 'qa rounds', 'qa performance', 'qa person', 'per qa person', 'qa reviewer', 'reviewed by', 'qa people performance', 'rounds passed', 'qa total', 'qa dashboard', 'qa dashboard total', 'qa rounds total', 'qa skipped rounds'],
    description: 'QA dashboard rows: one per QA round linked to a domain (archived rounds of completed domains and Terminated domains without a verdict left out). A round counts as passed when its result is QA Pass (the current round passes when the domain is QA Pass, submitted or ReviewPending). Pass rate = passed / rounds.',
    source: 'backend/controllers/qaController.js getQAStats',
    stages: QA_ROUND_STAGES,
    measures: [
      { id: 'passed', label: 'Passed', when: eq('$qaResult', 'QA Pass') },
      { id: 'failed', label: 'Failed', when: eq('$qaResult', 'QA Fail') },
      { id: 'doubt', label: 'Doubt', when: eq('$qaResult', 'QA Doubt') },
      { id: 'rejected', label: 'Rejected', when: eq('$qaResult', 'QA Reject') },
    ],
    rate: { measure: 'passed', label: 'Pass rate' },
    extraDims: {
      qaResult: { label: 'QA result', path: 'qaResult', kind: 'enum', values: ['QA Pass', 'QA Fail', 'QA Doubt', 'QA Reject', 'QA Skipped', 'QA Pending', 'Assigned', 'QA Running', 'Revised File'] },
      project: { label: 'Project', path: '_domain.taskId', kind: 'task', hint: 'project code like RD-655' },
    },
  },
  {
    collection: 'qadatas', id: 'qa_records', base: true, label: 'QA records', unit: 'QA records', defaultDate: 'submitted',
    aliases: ['qa records', 'qa reviews', 'qa entries', 'qa records failed', 'qa outcome'],
    description: 'Every stored QA record (one per review), by its QA outcome. For the QA dashboard numbers use QA dashboard rounds.',
    source: 'qadatas collection',
    stages: [],
  },
  {
    collection: 'domains', id: 'performance_report', label: 'Performance report', unit: 'developer-domain rows', defaultDate: 'assigned',
    aliases: ['performance report', 'developer performance', 'developer wise performance', 'performance of developers', 'team performance', 'on time vs delayed'],
    description: 'One row per developer per domain (a shared domain counts for each developer). Completed = submitted; on time = submitted, never delayed, completed by target date; delayed = submitted and delayed or completed late; pending = not submitted and not Terminated. Date filter: the domain assign date.',
    source: 'backend/controllers/performanceController.js getPerformanceReport',
    stages: [{ $match: { 'developers.0': { $exists: true } } }, { $unwind: '$developers' }],
    measures: [
      { id: 'completed', label: 'Completed', when: submitted },
      { id: 'onTime', label: 'On time', when: { $and: [submitted, eq('$delayedCount', 0), { $or: [eq('$targetDate', null), { $lte: ['$completeDate', '$targetDate'] }] }] } },
      { id: 'delayed', label: 'Delayed', when: { $and: [submitted, { $or: [{ $gt: ['$delayedCount', 0] }, { $and: [{ $ne: ['$targetDate', null] }, { $ne: ['$completeDate', null] }, { $gt: ['$completeDate', '$targetDate'] }] }] }] } },
      { id: 'pending', label: 'Pending', when: { $and: [{ $ne: ['$status', 'submitted'] }, { $ne: ['$status', 'Terminated'] }] } },
      { id: 'terminated', label: 'Terminated', when: eq('$status', 'Terminated') },
    ],
  },
  {
    collection: 'domains', id: 'developer_summary', label: 'Developer summary', unit: 'developer-domain rows', defaultDate: 'developerAssigned', needsTask: true,
    aliases: ['developer summary', 'dev summary', 'developer work summary', 'iterations', 'rejections per developer', 'r&d completed', 'r&d domains completed'],
    description: 'One row per developer per domain. Submitted; delayed = submitted and delayed or completed late; R&D completed = submitted and an R&D task or moved to R&D; iterations = the domain was rejected back to that developer at least once. Date filter: the developer assign date.',
    source: 'backend/controllers/devSummaryController.js loadDeveloperSummary',
    stages: [{ $unwind: '$developers' }],
    measures: [
      { id: 'submitted', label: 'Submitted', when: submitted },
      { id: 'delayed', label: 'Delayed', when: { $and: [submitted, { $or: [{ $gte: [{ $ifNull: ['$delayedCount', 0] }, 1] }, lateDates] }] } },
      { id: 'rdCompleted', label: 'R&D completed', when: { $and: [submitted, { $or: [eq('$_task.taskType', 'R&D'), { $gte: [{ $ifNull: ['$inRDCount', 0] }, 1] }] }] } },
      { id: 'iterations', label: 'Iterations', when: { $anyElementTrue: [{ $map: { input: { $ifNull: ['$rejectHistory', []] }, as: 'r', in: { $and: [eq('$$r.developerId', '$developers'), { $gt: ['$$r.count', 0] }] } } }] } },
    ],
  },
  {
    collection: 'domains', id: 'kpi_submitted', label: 'KPI submitted domains', unit: 'domains', defaultDate: 'completed', needsTask: true,
    aliases: ['kpi', 'kpi count', 'kpi domains', 'feasibility count', 'poc count', 'r&d count', 'for kpi', 'kpi benchmark'],
    description: 'Developer KPI inputs: submitted domains of R&D-department tasks, by KPI category: R&D (moved to R&D), POC (POC task) or Feasibility (any other). Date filter: the completion date. The KPI score itself is not computed here.',
    source: 'backend/controllers/kpi/kpiController.js getTeamCounts',
    stages: [
      { $match: { status: 'submitted', '_task.department': 'R&D' } },
      { $addFields: { kpiCategory: { $switch: { branches: [
        { case: { $gte: [{ $ifNull: ['$inRDCount', 0] }, 1] }, then: 'R&D' },
        { case: eq('$_task.taskType', 'POC'), then: 'POC' },
      ], default: 'Feasibility' } } } },
    ],
    extraDims: { kpiCategory: { label: 'KPI category', path: 'kpiCategory', kind: 'enum', values: ['R&D', 'POC', 'Feasibility'] } },
  },
  {
    collection: 'qadatas', id: 'qa_errors', base: true, label: 'QA errors', unit: 'QA errors', defaultDate: 'submitted',
    aliases: ['qa errors', 'qa defects', 'qa issues', 'errors by type', 'dev status of qa errors', 'unresolved qa errors'],
    description: 'Individual QA errors logged on QA records (unwound from qadatas.qaErrors).',
    source: 'backend/models/qaModal.js qaErrors',
    stages: [{ $unwind: '$qaErrors' }],
    measures: [
      { id: 'pending', label: 'Dev pending', when: eq('$qaErrors.devStatus', 'Pending') },
      { id: 'resolved', label: 'Dev resolved', when: eq('$qaErrors.devStatus', 'Resolved') },
      { id: 'qaPass', label: 'QA pass', when: eq('$qaErrors.errorStatus', 'QA Pass') },
      { id: 'qaReject', label: 'QA reject', when: eq('$qaErrors.errorStatus', 'QA Reject') },
    ],
    extraDims: {
      errorType: { label: 'Error type', path: 'qaErrors.errorType', kind: 'enum' },
      devStatus: { label: 'Dev status', path: 'qaErrors.devStatus', kind: 'enum', values: ['Pending', 'Resolved', 'No Error'] },
      errorStatus: { label: 'Error QA status', path: 'qaErrors.errorStatus', kind: 'enum', values: ['QA Pending', 'QA Pass', 'QA Reject'] },
      pmStatus: { label: 'PM status', path: 'qaErrors.pmStatus', kind: 'enum', values: ['Pending', 'Requested', 'Approved', 'Rejected'] },
    },
  },
  {
    collection: 'qadatas', id: 'qa_doubts', base: true, label: 'QA doubts', unit: 'QA doubts', defaultDate: 'submitted',
    aliases: ['qa doubts', 'doubts raised by qa', 'pending qa doubts'],
    description: 'Individual QA doubts logged on QA records (unwound from qadatas.qaDoubts).',
    source: 'backend/models/qaModal.js qaDoubts',
    stages: [{ $unwind: '$qaDoubts' }],
    measures: [
      { id: 'pending', label: 'Pending', when: eq('$qaDoubts.doubtStatus', 'Pending') },
      { id: 'markedError', label: 'Marked as Error', when: eq('$qaDoubts.doubtStatus', 'Marked as Error') },
      { id: 'markedNoError', label: 'Marked as No Error', when: eq('$qaDoubts.doubtStatus', 'Marked as No Error') },
    ],
    extraDims: {
      doubtStatus: { label: 'Doubt status', path: 'qaDoubts.doubtStatus', kind: 'enum', values: ['Pending', 'Marked as Error', 'Marked as No Error'] },
      doubtAssignee: { label: 'Doubt assignee', path: 'qaDoubts.assignees', kind: 'user', array: true },
    },
  },
  {
    collection: 'qadatas', id: 'qa_time_logs', base: true, label: 'QA time logs', unit: 'QA sessions', defaultDate: 'submitted',
    aliases: ['qa time', 'qa hours', 'qa duration', 'time spent in qa', 'qa time logs'],
    description: 'QA review sessions logged on QA records (unwound from qadatas.timeLogs), with total hours.',
    source: 'backend/models/qaModal.js timeLogs / qaKpiController.js',
    stages: [{ $unwind: '$timeLogs' }],
    measures: [
      { id: 'totalHours', label: 'Total hours', kind: 'sum', expr: '$timeLogs.durationMs', format: 'ms_hours' },
    ],
    extraDims: {
      sessionQaPerson: { label: 'Session QA person', path: 'timeLogs.qaPersonId', kind: 'user' },
      qaEndStatus: { label: 'End status', path: 'timeLogs.qaEndStatus', kind: 'enum' },
    },
  },
];

// ============ Other records: POCs, annotations, activity logs, KPI targets and snapshots =========
/** Metrics for POCs, domain annotations, activity logs, and KPI targets/snapshots (D:/work/ACT-TMS-Dashboard). */
export const OPERATION_METRICS: Metric[] = [
  {
    collection: 'pocs', id: 'pocs', base: true, label: 'POCs', defaultDate: 'date', unit: 'POCs',
    aliases: ['pocs', 'poc documents', 'proof of concept docs', 'poc forms', 'poc created'],
    description: 'POC (Proof of Concept) documents created for tasks.',
    source: 'backend/models/POC.js',
    stages: [],
  },
  {
    collection: 'annotations', id: 'annotations', base: true, label: 'Annotations', defaultDate: 'assigned', unit: 'annotations',
    aliases: ['annotations', 'domain annotations', 'scope annotations', 'annotated domains'],
    description: 'Domain annotation documents storing search/PDP/review scopes and complexity.',
    source: 'backend/models/Annotation.js',
    stages: [],
  },
  {
    collection: 'activitylogs', id: 'activity_logs', base: true, label: 'Activity logs', defaultDate: 'timestamp', unit: 'log entries',
    aliases: ['activity logs', 'audit logs', 'recent activity', 'action history', 'who changed'],
    description: 'Audit activity log entries recorded across tasks and domains.',
    source: 'backend/models/ActivityLog.js',
    stages: [],
  },
  {
    collection: 'teamkpitargets', id: 'team_kpi_targets', base: true, label: 'Team KPI targets', defaultDate: 'created', unit: 'target entries',
    aliases: ['team kpi targets', 'tl kpi targets', 'atl targets', 'monthly kpi targets'],
    description: 'Monthly TL / ATL task targets (unwound from teamkpitargets.targets).',
    source: 'backend/models/TeamKPITarget.js',
    stages: [{ $unwind: '$targets' }],
    measures: [{ id: 'totalTarget', label: 'Total target', kind: 'sum', expr: { $ifNull: ['$targets.taskTarget', 0] } }],
    extraDims: {
      targetUser: { label: 'Target user', path: 'targets.userId', kind: 'user' },
    },
  },
  {
    collection: 'kpisnapshots', id: 'kpi_snapshots', base: true, label: 'KPI snapshots', defaultDate: 'snapshot', unit: 'snapshots',
    aliases: ['kpi snapshots', 'eligible developers snapshot', 'monthly kpi snapshot'],
    description: 'Monthly snapshots of eligible developers for KPI scoring.',
    source: 'backend/models/KPISnapshot.js',
    stages: [],
    measures: [{ id: 'eligibleDevs', label: 'Eligible devs', kind: 'sum', expr: '$totalEligibleDevs' }],
  },
];
