/**
 * Domain metrics: the TMS dashboard's domain status cards and lists (D:/work/ACT-TMS-Dashboard, read-only).
 * A domain is one website under a task; the dashboard counts domain rows, so every answer gives the domain count
 * and the number of distinct tasks they belong to.
 */
import type { Document } from 'mongodb';
import { FEASIBLE_MATCH, NOT_FEASIBLE_MATCH, PARTIAL_FEASIBLE_MATCH } from './dimensions.js';
import type { Companion, Metric } from './types.js';

const STATS = 'backend/controllers/taskController.js getTaskPageStats';
const base = { collection: 'domains', defaultDate: 'taskAssigned', unit: 'domains' } as const;

/** Cards that count one exact status. */
const statusCard = (id: string, label: string, status: string, aliases: string[], extra = '', companion?: Companion): Metric => ({
  ...base, id, label, aliases,
  description: `Domains whose status is exactly "${status}"${extra}.`,
  source: `${STATS}: ${label}`,
  stages: [{ $match: { status } }],
  ...(companion ? { companion } : {}),
});

/** A domain's status shows only where it is now; the QA rounds (the QA Dashboard rows) keep every result. */
const qaRounds = (result: string): Companion => ({ metric: 'qa_rounds', filters: { qaResult: result }, label: `QA rounds with result ${result} (QA Dashboard)` });
const everInQa: Companion = { metric: 'total', filters: { qaReviewed: 'yes' }, label: 'Domains that ever went to QA' };
const NOW = ' right now; a domain moves on once QA is done';
/** Statuses of a domain that is in QA right now. */
const IN_QA_STATUSES = ['QA Pending', 'Submitted For QA', 'Assigned', 'QA Running', 'Revised File', 'QA Doubt', 'QA Fail', 'QA Reject'];

/** Statuses counted by "Currently In Delay" (utils/response.js CURRENTLY_DELAYED_STATUSES). */
const CURRENTLY_DELAYED_STATUSES = ['delayed', 'in-progress', 'Under-Development', 'Submitted For QA', 'ReviewPending', 'QA Pass', 'QA Fail', 'QA Doubt', 'QA Running', 'QA Pending', 'QA Reject'];
const REOPENED_ACTIVE_STATUSES = ['Reopened', 'YetToAssign', 'pending', 'in-progress', 'Under-Development', 'delayed'];
const REOPENED_ANY: Document = { $or: [{ status: 'Reopened' }, { reopenedFrom: { $ne: null } }, { 'previousSubmittedInfo.0': { $exists: true } }, { '_task.reopenReference.taskId': { $ne: null } }] };
const FEASIBLE = FEASIBLE_MATCH;
const bothDates = (cmp: '$gt' | '$lte'): Document => ({ $and: [{ $eq: [{ $type: '$completeDate' }, 'date'] }, { $eq: [{ $type: '$targetDate' }, 'date'] }, { [cmp]: ['$completeDate', '$targetDate'] }] });

export const DOMAIN_METRICS: Metric[] = [
  {
    ...base, id: 'total', base: true, label: 'All domains',
    aliases: ['total', 'all domains', 'total domains', 'all websites', 'dashboard total', 'per status', 'status wise'],
    description: 'Every domain of an existing task (the dashboard Total card).',
    source: `${STATS}: total`,
    stages: [],
  },
  {
    ...base, id: 'open', label: 'Open domains',
    aliases: ['open', 'open domains', 'open tasks', 'active domains', 'not finished', 'unfinished', 'still open', 'not completed', 'yet to be done', 'due'],
    description: 'Every domain not finished: status is neither submitted nor Terminated (chatbot definition; the dashboard has no Open card).',
    source: 'chatbot definition',
    stages: [{ $match: { status: { $nin: ['submitted', 'Terminated'] } } }],
  },
  statusCard('pending', 'Pending', 'pending', ['pending', 'pending tasks', 'pending domains'], ' (not every unfinished domain: that is "open")'),
  statusCard('in_progress', 'In-Progress', 'in-progress', ['in progress', 'in-progress', 'inprogress']),
  statusCard('delayed', 'Delayed', 'delayed', ['delayed', 'delayed status', 'delayed card'], ' (the Delayed card; everything late right now is "currently in delay")'),
  statusCard('under_development', 'Under Development', 'Under-Development', ['under development', 'under-development', 'in development', 'being developed']),
  statusCard('review_pending', 'Review Pending', 'ReviewPending', ['review pending', 'pending review', 'waiting for review', 'in review'], ' (waiting for QA is the QA Pending status)'),
  statusCard('yet_to_assign', 'Yet To Assign', 'YetToAssign', ['yet to assign', 'unassigned', 'not assigned yet'], ' (not assigned to anyone yet)'),
  statusCard('in_rnd', 'In-R&D', 'in-R&D', ['in r&d', 'in-r&d', 'r&d status', 'in rnd', 'in research'], ' right now (every domain with R&D work, now or before, is the filter R&D work: yes)'),
  statusCard('on_hold', 'On-Hold', 'On-Hold', ['on hold', 'on-hold', 'onhold', 'paused']),
  statusCard('terminated', 'Terminated', 'Terminated', ['terminated', 'cancelled', 'canceled']),
  statusCard('submitted', 'Submitted', 'submitted', ['submitted', 'delivered', 'completed domains', 'done'], ' (delivered; "Project posted" is only the feasible ones posted to the client after a sale)'),
  statusCard('qa_pass', 'QA Pass', 'QA Pass', ['qa pass', 'qa passed', 'passed qa'], NOW, qaRounds('QA Pass')),
  statusCard('qa_fail', 'QA Fail', 'QA Fail', ['qa fail', 'qa failed', 'failed qa'], NOW, qaRounds('QA Fail')),
  statusCard('qa_doubt', 'QA Doubt', 'QA Doubt', ['qa doubt'], NOW, qaRounds('QA Doubt')),
  statusCard('qa_running', 'QA Running', 'QA Running', ['qa running', 'qa in progress'], NOW, qaRounds('QA Running')),
  statusCard('qa_pending', 'QA Pending', 'QA Pending', ['qa pending', 'waiting for qa'], NOW, qaRounds('QA Pending')),
  statusCard('qa_reject', 'QA Reject', 'QA Reject', ['qa reject', 'qa rejected'], NOW, qaRounds('QA Reject')),
  statusCard('submitted_for_qa', 'Submitted For QA', 'Submitted For QA', ['submitted for qa', 'sent for qa', 'waiting in qa queue'], NOW, everInQa),
  statusCard('assigned_qa', 'Assigned (QA)', 'Assigned', ['assigned status', 'qa assigned'], NOW, qaRounds('Assigned')),
  statusCard('revised_file', 'Revised File', 'Revised File', ['revised file', 'file revised'], NOW, qaRounds('Revised File')),
  {
    ...base, id: 'in_qa_now', label: 'Currently in QA',
    aliases: ['in qa', 'currently in qa', 'under qa', 'in qa now', 'being reviewed by qa', 'qa stage'],
    description: `Domains whose status is a QA status right now: ${IN_QA_STATUSES.join(', ')}.`,
    source: 'backend/models/Domain.js status (QA statuses)',
    stages: [{ $match: { status: { $in: IN_QA_STATUSES } } }],
    companion: everInQa,
  },
  statusCard('rejected', 'Rejected', 'Rejected', ['rejected domains', 'rejected status']),
  {
    ...base, id: 'currently_delayed', label: 'Currently in delay',
    aliases: ['currently in delay', 'currently delayed', 'overdue', 'running late', 'behind schedule', 'late right now', 'past target date', 'past due', 'in delay'],
    description: 'Domains in an active status (delayed, in-progress, Under-Development, Submitted For QA, ReviewPending or a QA status) AND (status delayed OR delayed at least once OR target date passed).',
    source: 'backend/utils/response.js currentlyDelayedExpr + CURRENTLY_DELAYED_STATUSES',
    stages: [{ $match: { status: { $in: CURRENTLY_DELAYED_STATUSES }, $or: [{ status: 'delayed' }, { delayedCount: { $gte: 1 } }, { $expr: { $and: [{ $eq: [{ $type: '$targetDate' }, 'date'] }, { $lt: ['$targetDate', '$$NOW'] }] } }] } }],
  },
  {
    ...base, id: 'submitted_delayed', label: 'Submitted delayed',
    aliases: ['submitted delayed', 'submitted late', 'delivered late', 'completed late', 'submit late', 'submitted after target date'],
    description: 'Submitted domains with a developer that were delayed at some point OR completed after their target date.',
    source: `${STATS}: submittedDelayed`,
    stages: [{ $match: { status: 'submitted', 'developers.0': { $exists: true }, $or: [{ delayedCount: { $gte: 1 } }, { $expr: bothDates('$gt') }] } }],
  },
  {
    ...base, id: 'submitted_on_time', label: 'Submitted on time',
    aliases: ['on time', 'on-time', 'submitted on time', 'delivered on time', 'completed on time', 'within target date', 'submit on time'],
    description: 'Submitted domains never delayed (delayedCount 0) and completed on or before their target date (or with no target date).',
    source: 'backend/controllers/performanceController.js getPerformanceReport: isOnTime',
    stages: [{ $match: { status: 'submitted', delayedCount: 0, $or: [{ targetDate: null }, { $expr: { $lte: ['$completeDate', '$targetDate'] } }] } }],
  },
  {
    ...base, id: 'completed_after_target', label: 'Completed after target date',
    aliases: ['completed after target date', 'completed after their target date', 'finished after deadline', 'missed target date'],
    description: 'Finished domains (any status) whose completion date is later than their target date. Domains late right now are "Currently in delay".',
    source: 'chatbot definition',
    stages: [{ $match: { $expr: bothDates('$gt') } }],
  },
  {
    ...base, id: 'reopened', label: 'Reopened', needsTask: true,
    aliases: ['reopened', 'reopened tasks', 'reopened domains', 'reopen'],
    description: 'Reopened domains not yet submitted: reopened (status Reopened, a reopened copy, earlier submissions kept, or its task created by a reopen) and status Reopened, YetToAssign, pending, in-progress, Under-Development or delayed.',
    source: 'backend/utils/response.js reopenedDomainExpr(activeOnly) + REOPENED_ACTIVE_STATUSES',
    stages: [{ $match: { status: { $in: REOPENED_ACTIVE_STATUSES }, ...REOPENED_ANY } }],
  },
  {
    ...base, id: 'ever_reopened', label: 'Ever reopened', needsTask: true,
    aliases: ['ever reopened', 'reopened at any time', 'reopened before', 'reopen history', 'were reopened'],
    description: 'Domains that were reopened at some point, whatever their status now.',
    source: 'backend/utils/response.js reopenedDomainExpr',
    stages: [{ $match: REOPENED_ANY }],
  },
  {
    ...base, id: 'escalated', label: 'Escalated', needsTask: true,
    aliases: ['escalated', 'escalated tasks', 'escalated domains', 'escalations apply', 'have open escalations', 'under escalation'],
    description: 'Domains covered by an Open escalation on their task.',
    source: 'backend/utils/response.js activeEscalationExpr',
    stages: [{ $match: { $expr: { $gt: [{ $size: { $filter: { input: { $ifNull: ['$_task.escalations', []] }, as: 'e', cond: { $and: [{ $eq: ['$$e.status', 'Open'] }, { $in: ['$_id', { $ifNull: ['$$e.domainIds', []] }] }] } } } }, 0] } } }],
  },
  {
    ...base, id: 'feasible', label: 'Feasible (submitted)',
    aliases: ['feasible', 'feasible domains', 'feasible tasks', 'submitted feasible', 'sales outcomes', 'sales outcome'],
    description: 'Submitted domains whose submission says feasible. One sales outcome (In discussion, Lost, Project on board…) is a sales outcome filter on these; group by sales outcome for all of them.',
    source: 'backend/controllers/salesOutcomeController.js FEASIBLE_SUBMITTED_MATCH',
    stages: [{ $match: FEASIBLE }],
  },
  {
    ...base, id: 'not_feasible', label: 'Not feasible',
    aliases: ['not feasible', 'infeasible', 'not possible', 'feasible no'],
    description: 'Submitted domains whose submission says not feasible and that are not partially feasible.',
    source: 'backend/controllers/feasibleController.js getNotFeasibleTasks',
    stages: [{ $match: NOT_FEASIBLE_MATCH }],
  },
  {
    ...base, id: 'partially_feasible', label: 'Partially feasible',
    aliases: ['partially feasible', 'partial feasible', 'partly feasible'],
    description: 'Submitted domains not fully feasible but marked partially feasible.',
    source: 'backend/controllers/feasibleController.js getNotFeasibleTasks?partial=true',
    stages: [{ $match: PARTIAL_FEASIBLE_MATCH }],
  },
  {
    ...base, id: 'no_sales_outcome', label: 'No sales outcome yet',
    aliases: ['no sales outcome', 'without sales outcome', 'no outcome yet', 'sales outcome pending', 'outcome not set'],
    description: 'Feasible submitted domains whose sales outcome is not set.',
    source: 'backend/controllers/salesOutcomeController.js computeSubmittedDomainsStats: noOutcome',
    stages: [{ $match: { ...FEASIBLE, salesOutcome: null } }],
  },
  {
    ...base, id: 'project_posted', label: 'Project posted',
    aliases: ['project posted', 'projects posted', 'posted to client', 'project on board', 'on board', 'won projects'],
    description: 'Submitted, feasible domains posted to the client (set when the sales outcome is "Project on board").',
    source: `${STATS}: ProjectPosted`,
    stages: [{ $match: { ...FEASIBLE, postedToClient: true } }],
  },
  {
    ...base, id: 'pending_post_to_client', label: 'Pending post to client',
    aliases: ['pending post to client', 'not posted to client', 'ready to post', 'unposted feasible'],
    description: 'Submitted feasible domains not yet posted to the client.',
    source: 'backend/models/Domain.js postedToClient',
    stages: [{ $match: { ...FEASIBLE, postedToClient: { $ne: true } } }],
  },
  {
    ...base, id: 'unassigned_dev', label: 'Unassigned developer domains',
    aliases: ['unassigned developer', 'no developer assigned', 'without developer', 'dev not assigned'],
    description: 'Active (not submitted or Terminated) domains of any status with no developer in their developer list. The status "not assigned to anyone yet" is Yet To Assign.',
    source: 'backend/models/Domain.js developers',
    stages: [{ $match: { status: { $nin: ['submitted', 'Terminated'] }, 'developers.0': { $exists: false } } }],
  },
  {
    ...base, id: 'qa_skipped', label: 'QA skipped domains',
    aliases: ['qa skipped', 'skipped qa', 'without qa'],
    description: 'Domains where QA was skipped.',
    source: 'backend/models/Domain.js qaSkipped',
    stages: [{ $match: { qaSkipped: true } }],
  },
  {
    ...base, id: 'extended_target_date', label: 'Extended target date domains',
    aliases: ['extended target date', 'target date extended', 'deadline extended'],
    description: 'Domains whose target date was extended at least once (oldTargetDate is set).',
    source: 'backend/models/Domain.js oldTargetDate',
    stages: [{ $match: { oldTargetDate: { $ne: null } } }],
  },
  {
    ...base, id: 'domain_rejections', label: 'Rejected domains (with count)',
    aliases: ['domain rejections', 'rejection count', 'rejected back to developer', 'domains with rejections'],
    description: 'Domains rejected back to developers at least once (rejectDomainCount > 0), with total rejection count. A QA verdict of reject is the QA Reject status.',
    source: 'backend/models/Domain.js rejectDomainCount',
    stages: [{ $match: { rejectDomainCount: { $gt: 0 } } }],
    measures: [{ id: 'totalRejections', label: 'Total rejections', kind: 'sum', expr: '$rejectDomainCount' }],
  },
  {
    ...base, id: 'developer_work_time', base: true, label: 'Developer work sessions', defaultDate: 'developerAssigned', unit: 'work sessions',
    aliases: ['developer work time', 'work timer', 'hours logged', 'time spent by developers', 'dev work hours'],
    description: 'Per-developer work timer entries on domains (running, paused, or done), with total logged hours.',
    source: 'backend/models/Domain.js developerWork',
    stages: [{ $unwind: '$developerWork' }],
    measures: [
      { id: 'totalHours', label: 'Total hours', kind: 'sum', expr: '$developerWork.totalTimeMs', format: 'ms_hours' },
      { id: 'running', label: 'Running', when: { $eq: ['$developerWork.status', 'running'] } },
      { id: 'done', label: 'Done', when: { $eq: ['$developerWork.status', 'done'] } },
    ],
    extraDims: {
      workDev: { label: 'Timer developer', path: 'developerWork.developerId', kind: 'user' },
      workStatus: { label: 'Work status', path: 'developerWork.status', kind: 'enum', values: ['running', 'paused', 'done'] },
    },
  },
];
