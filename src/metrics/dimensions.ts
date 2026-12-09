/**
 * Every filter / group-by dimension and every date field, per collection. Defined once: the prompt, the form schema,
 * the checks and the pipeline builder all read this file.
 */
import type { Document } from 'mongodb';
import type { Collection, DateField, Dimension } from './types.js';

// ============ Business rules used as computed filters ============================================
/**
 * Business rules shared by metrics and filters: which domains count as R&D work, feasible, gone through QA, or
 * assigned to a QA person. Each rule is copied from the dashboard backend (D:/work/ACT-TMS-Dashboard, read-only) and
 * checked against its own pipelines in tests/rules.test.ts. None of them is tied to a screen: any question can
 * combine them with any metric, filter or grouping.
 */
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

export const DOMAIN_STATUSES = [
  'pending', 'in-progress', 'delayed', 'submitted', 'in-R&D', 'Reopened', 'Terminated', 'YetToAssign', 'ReviewPending',
  'On-Hold', 'Under-Development', 'Rejected', 'QA Pending', 'Submitted For QA', 'Assigned', 'QA Running', 'Revised File',
  'QA Pass', 'QA Fail', 'QA Doubt', 'QA Reject',
] as const;
export const SALES_OUTCOMES = ['Client rejected solution', 'Solution cost high', 'Project on board', 'In discussion', 'Lost'] as const;
export const PLATFORMS = ['web', 'app', 'both (app & web)'] as const;
export const DEPARTMENTS = ['R&D', 'Operations'] as const;
export const TASK_TYPES = ['R&D', 'POC', 'Sample File', 'Dashboard', 'Feasibility Check & Sample'] as const;
export const DELIVERY_TYPES = ['api', 'data as a service', 'both(api & data as a service)', 'Crawling Code', 'Dashboard'] as const;
export const COMPLEXITIES = ['Low', 'Medium', 'High', 'Very High'] as const;
export const LOGIN_TYPES = ['Free login', 'Paid login'] as const;
export const FEASIBILITY_CATEGORIES = ['Technical Issues', 'Client Requirement'] as const;
export const REOPEN_REASONS = ['Development Side Issue', 'Client Side Feedback'] as const;
export const REOPEN_TEAMS = ['Sales Team', 'Developer Team', 'QA Team'] as const;
export const ROLES = ['Developer', 'TL', 'ATL', 'Manager', 'QA', 'QATL', 'Head', 'Admin', 'SuperAdmin', 'Sales', 'Marketing'] as const;
export const QA_OUTCOMES = ['QA Pass', 'QA Fail', 'QA Doubt', 'QA Reject'] as const;

/** Task fields as seen from a domain row (the domain's task is joined as "_task"). */
const taskDims = (prefix: string): Record<string, Dimension> => ({
  tl: { label: 'TL', path: `${prefix}assignedToTL`, kind: 'user', array: true, hint: 'team lead of the task' },
  manager: { label: 'Manager', path: `${prefix}assignedToManager`, kind: 'user', array: true, hint: 'manager of the task' },
  assignedBy: { label: 'Assigned by', path: `${prefix}assignedBy`, kind: 'user', hint: 'person who created/assigned the task' },
  head: { label: 'Head', path: `${prefix}assignedTo`, kind: 'user', array: true, hint: 'ops head assigned to the task' },
  department: {
    label: 'Department', path: `${prefix}department`, kind: 'enum', values: DEPARTMENTS, hint: 'task department',
    synonyms: { 'R&D': ['r&d', 'rnd'], Operations: ['operations', 'ops'] },
  },
  taskType: {
    label: 'Task type', path: `${prefix}taskType`, kind: 'enum', values: TASK_TYPES,
    synonyms: {
      POC: ['poc', 'proof of concept'],
      Dashboard: ['dashboard'],
      'Sample File': ['sample file'],
      'Feasibility Check & Sample': ['feasibility check', 'feasibility sample'],
    },
  },
  deliveryType: {
    label: 'Delivery type', path: `${prefix}typeOfDelivery`, kind: 'enum', values: DELIVERY_TYPES,
    synonyms: {
      api: ['api delivery', 'via api'],
      'data as a service': ['data as a service', 'daas'],
      'both(api & data as a service)': ['both api and daas', 'api and data as a service'],
      'Crawling Code': ['crawling code'],
    },
  },
  complexity: { label: 'Complexity', path: `${prefix}complexity`, kind: 'enum', values: COMPLEXITIES },
  industry: { label: 'Industry', path: `${prefix}industryType`, kind: 'enum', hint: 'e.g. E-Commerce, Travel & Tourism' },
  tlApproved: { label: 'TL approved', path: `${prefix}tlApproved`, kind: 'bool', hint: 'yes / no' },
  managerApproved: { label: 'Manager approved', path: `${prefix}managerApproved`, kind: 'bool', hint: 'yes / no' },
  reopenCount: { label: 'Reopen count', path: `${prefix}reopenCount`, kind: 'number', hint: 'number of reopens' },
  taskEscalationCount: { label: 'Task escalation count', path: `${prefix}escalationCount`, kind: 'number', hint: 'number of escalations on task' },
});

export const DIMENSIONS: Record<Collection, Record<string, Dimension>> = {
  domains: {
    developer: { label: 'Developer', path: 'developers', kind: 'user', array: true, hint: 'developer who submits it' },
    project: { label: 'Project', path: 'taskId', kind: 'task', hint: 'project code like RD-655' },
    status: { label: 'Status', path: 'status', kind: 'enum', values: DOMAIN_STATUSES },
    region: { label: 'Region', path: 'Region', kind: 'enum', hint: 'country, e.g. India' },
    platform: {
      label: 'Platform', path: 'typeOfPlatform', kind: 'enum', values: PLATFORMS,
      synonyms: { web: ['web', 'website'], app: ['app', 'mobile app'], 'both (app & web)': ['both app and web', 'app and web'] },
    },
    salesOutcome: {
      label: 'Sales outcome', path: 'salesOutcome', kind: 'enum', values: SALES_OUTCOMES,
      synonyms: {
        'Client rejected solution': ['client rejected', 'rejected solution'],
        'Solution cost high': ['cost high', 'cost is high', 'cost was high', 'too expensive'],
        'Project on board': ['on board', 'onboard', 'posted'],
        'In discussion': ['in discussion', 'discussing'],
        Lost: ['lost', 'lose', 'did not win', 'not win'],
      },
    },
    postedToClient: { label: 'Posted to client', path: 'postedToClient', kind: 'bool', hint: 'yes / no' },
    postedBy: { label: 'Posted by', path: 'postedBy', kind: 'user', hint: 'the sales person who posted the domain to the client' },
    qaSkipped: { label: 'QA skipped', path: 'qaSkipped', kind: 'bool', hint: 'yes / no' },
    rndWork: {
      label: 'R&D work', path: '_rndWork', kind: 'bool', compute: RND_WORK_STAGES, needsTask: true,
      hint: 'yes = an R&D task, in R&D now, or moved to R&D at some point ("R&D domains")',
      rule: 'R&D work = a domain of an R&D-type task, in status in-R&D, or moved to R&D at some point (inRDCount > 0)',
    },
    feasibility: {
      label: 'Feasibility', path: '_feasibility', kind: 'enum', values: FEASIBILITY_VALUES, compute: FEASIBILITY_STAGES,
      rule: 'Feasibility (submitted domains only) = Feasible if the submission says feasible, else Partially feasible if it says partially feasible, else Not feasible',
    },
    qaReviewed: {
      label: 'Went through QA', path: '_qaReviewed', kind: 'bool', compute: QA_REVIEWED_STAGES,
      hint: 'yes = sent to QA at least once, whatever its status now',
      rule: 'Went through QA = the domain has a current or an earlier QA round',
      synonyms: { yes: ['sent to qa', 'went to qa', 'gone to qa', 'went through qa', 'reviewed by qa', 'ever in qa', 'qa history'] },
    },
    qaPersonAssigned: {
      label: 'Assigned to QA', path: '_qaPersonAssigned', kind: 'bool', compute: QA_PERSON_STAGES,
      hint: 'yes = its current QA round has a QA person ("assigned to QA")',
      rule: 'Assigned to QA = the current QA round of the domain has a QA person',
      synonyms: { yes: ['assigned to qa', 'assign to qa', 'assigned qa person', 'with a qa person'] },
    },
    feasibilityCategory: { label: 'Feasibility category', path: 'feasibilityCategory', kind: 'enum', values: FEASIBILITY_CATEGORIES },
    reopenReason: {
      label: 'Reopen reason', path: 'reopenReason', kind: 'enum', values: REOPEN_REASONS,
      synonyms: {
        'Development Side Issue': ['development side', 'dev side issue'],
        'Client Side Feedback': ['client side', 'client feedback'],
      },
    },
    reopenAccountableTeam: {
      label: 'Accountable team', path: 'reopenAccountableTeam', kind: 'enum', values: REOPEN_TEAMS,
      synonyms: {
        'Sales Team': ['sales team'],
        'Developer Team': ['developer team', 'dev team'],
        'QA Team': ['qa team'],
      },
    },
    reopenedBy: { label: 'Reopened by', path: 'reopenedBy.id', kind: 'user' },
    proxy: { label: 'Proxy', path: 'proxy', kind: 'enum' },
    security: { label: 'Security', path: 'security', kind: 'enum' },
    delayedCount: { label: 'Times delayed', path: 'delayedCount', kind: 'number' },
    rejectCount: { label: 'Times rejected', path: 'rejectDomainCount', kind: 'number' },
    inRDCount: { label: 'Times in R&D', path: 'inRDCount', kind: 'number' },
    domainEscalationCount: { label: 'Escalation count', path: 'escalationCount', kind: 'number' },
    deliveredCount: { label: 'Delivered count', path: 'deliveredCount', kind: 'number' },
    ...taskDims('_task.'),
  },
  tasks: {
    project: { label: 'Project', path: '_id', kind: 'task', hint: 'project code like RD-655' },
    sampleRequired: { label: 'Sample file required', path: 'sampleFileRequired', kind: 'bool', hint: 'yes / no' },
    userLogin: { label: 'Login required', path: 'userLogin', kind: 'bool', hint: 'yes / no' },
    loginType: { label: 'Login type', path: 'loginType', kind: 'enum', values: LOGIN_TYPES },
    taskFeasible: { label: 'Task feasible', path: 'fessible', kind: 'bool', hint: 'yes / no' },
    country: { label: 'Country', path: 'country', kind: 'enum', array: true },
    frequency: { label: 'Frequency', path: 'frequency', kind: 'enum' },
    outputFormat: { label: 'Output format', path: 'oputputFormat', kind: 'enum' },
    rpm: { label: 'RPM', path: 'RPM', kind: 'number' },
    expectedDeliveryCount: { label: 'Expected deliveries', path: 'expectedDeliveryCount', kind: 'number' },
    ...taskDims(''),
  },
  users: {
    role: {
      label: 'Role', path: 'role', kind: 'enum', values: ROLES,
      synonyms: {
        TL: ['team lead', 'team leader', 'tl', 'lead a team'],
        ATL: ['atl', 'assistant team lead'],
        QA: ['qa', 'qa person', 'qa people', 'qa team', 'qa member', 'qa reviewer'],
        Manager: ['manager', 'managers'],
        Developer: ['developer', 'developers'],
      },
    },
    department: { label: 'Department', path: 'department', kind: 'enum' },
    designation: { label: 'Designation', path: 'designation', kind: 'enum' },
    reportsTo: { label: 'Reports to', path: 'reportingTo', kind: 'user', hint: 'the person they report to' },
    active: { label: 'Active', path: 'isActive', kind: 'bool', hint: 'yes / no' },
  },
  qadatas: {
    qaPerson: { label: 'QA person', path: 'assignedTo', kind: 'user', array: true, hint: 'the QA reviewer who reviews the round and passes, fails or rejects it' },
    submittedBy: { label: 'Submitted by', path: 'submittedBy', kind: 'user', hint: 'developer who submitted for QA' },
    qaOutcome: {
      label: 'QA outcome', path: 'qaOutcome', kind: 'enum', values: QA_OUTCOMES,
      synonyms: {
        'QA Pass': ['qa pass', 'passed qa'],
        'QA Fail': ['qa fail', 'failed qa'],
        'QA Doubt': ['qa doubt'],
        'QA Reject': ['qa reject', 'rejected by qa'],
      },
    },
    errorsSubmittedToDev: { label: 'Errors sent to dev', path: 'errorsSubmittedToDev', kind: 'bool', hint: 'yes / no' },
    fileRejectionResubmit: { label: 'File rejection resubmit', path: 'fileRejectionResubmit', kind: 'bool', hint: 'yes / no' },
    round: { label: 'QA round', path: 'round', kind: 'number' },
    qaFailCount: { label: 'QA fail count', path: 'qaFailCount', kind: 'number' },
    totalQATimeMs: { label: 'Total QA time (ms)', path: 'totalQATimeMs', kind: 'number' },
  },
  pocs: {
    project: { label: 'Project', path: 'taskId', kind: 'task', hint: 'project code like RD-655' },
    industry: { label: 'Industry', path: 'Industry', kind: 'enum' },
    outputFormat: { label: 'Output format', path: 'OutputFormat', kind: 'enum' },
    deliveryMode: { label: 'Delivery mode', path: 'OutputDeliveryMode', kind: 'enum' },
    frequency: { label: 'Frequency', path: 'Frequency', kind: 'enum' },
    clientGeography: { label: 'Client geography', path: 'ClientGeography', kind: 'enum' },
    assignedByName: { label: 'Assigned by', path: 'asignedBy', kind: 'enum' },
  },
  annotations: {
    region: { label: 'Region', path: 'region', kind: 'enum' },
    complexity: { label: 'Complexity', path: 'complexity', kind: 'enum' },
    tlName: { label: 'TL', path: 'tl', kind: 'enum', array: true },
  },
  activitylogs: {
    project: { label: 'Project', path: 'taskId', kind: 'task', hint: 'project code like RD-655' },
    action: { label: 'Action', path: 'action', kind: 'enum' },
    role: { label: 'Role', path: 'role', kind: 'enum', values: ROLES },
    changedBy: { label: 'Changed by', path: 'changedBy', kind: 'enum' },
  },
  teamkpitargets: {
    month: { label: 'Month', path: 'month', kind: 'enum', hint: 'YYYY-MM' },
  },
  kpisnapshots: {
    year: { label: 'Year', path: 'year', kind: 'enum' },
    month: { label: 'Month', path: 'month', kind: 'enum' },
  },
};

export const DATE_FIELDS: Record<Collection, Record<string, DateField>> = {
  domains: {
    taskAssigned: { label: 'task assigned', path: '_task.taskAssignedDate' },
    assigned: { label: 'assigned', path: 'assignDate' },
    developerAssigned: { label: 'developer assigned', path: 'devloperAssignDate' },
    target: { label: 'target date', path: 'targetDate' },
    completed: { label: 'completed', path: 'completeDate' },
    reopened: { label: 'reopened', path: 'reopenedAt' },
    posted: { label: 'posted to client', path: 'postedAt' },
    onHold: { label: 'put on hold', path: 'onHoldAt' },
    created: { label: 'created', path: 'createdAt' },
  },
  tasks: {
    assigned: { label: 'assigned', path: 'taskAssignedDate' },
    completed: { label: 'completed', path: 'completeDate' },
    deliveryStart: { label: 'delivery start', path: 'deliveryStartDate' },
    deliveryEnd: { label: 'delivery end', path: 'deliveryEndDate' },
    created: { label: 'created', path: 'createdAt' },
    raised: { label: 'escalation raised', path: 'escalations.raisedAt' },
  },
  users: {
    created: { label: 'joined', path: 'createdAt' },
  },
  qadatas: {
    submitted: { label: 'submitted for QA', path: 'submittedAt' },
    picked: { label: 'picked for QA', path: 'pickedAt' },
    errorsSubmitted: { label: 'errors sent to dev', path: 'errorsSubmittedAt' },
    created: { label: 'created', path: 'createdAt' },
  },
  pocs: {
    date: { label: 'POC date', path: 'date' },
    created: { label: 'created', path: 'createdAt' },
  },
  annotations: {
    assigned: { label: 'assigned', path: 'assignDate' },
    completed: { label: 'completed', path: 'completeDate' },
    created: { label: 'created', path: 'createdAt' },
  },
  activitylogs: {
    timestamp: { label: 'logged at', path: 'timestamp' },
  },
  teamkpitargets: {
    created: { label: 'created', path: 'createdAt' },
  },
  kpisnapshots: {
    snapshot: { label: 'snapshot date', path: 'snapshotDate' },
    created: { label: 'created', path: 'createdAt' },
  },
};

/** Every date field id that exists anywhere (the form schema's enum). */
export const ALL_DATE_IDS = [...new Set(Object.values(DATE_FIELDS).flatMap((d) => Object.keys(d)))];
