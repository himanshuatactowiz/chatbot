/**
 * Every filter / group-by dimension and every date field, per collection. Defined once: the prompt, the form schema,
 * the checks and the pipeline builder all read this file.
 */
import type { Collection, DateField, Dimension } from './types.js';

export const DOMAIN_STATUSES = [
  'pending', 'in-progress', 'delayed', 'submitted', 'in-R&D', 'Reopened', 'Terminated', 'YetToAssign', 'ReviewPending',
  'On-Hold', 'Under-Development', 'Rejected', 'QA Pending', 'Submitted For QA', 'Assigned', 'QA Running', 'Revised File',
  'QA Pass', 'QA Fail', 'QA Doubt', 'QA Reject',
] as const;
export const SALES_OUTCOMES = ['Client rejected solution', 'Solution cost high', 'Project on board', 'In discussion', 'Lost'] as const;
export const PLATFORMS = ['web', 'app', 'both (app & web)'] as const;
export const DEPARTMENTS = ['R&D', 'Operations'] as const;
export const TASK_TYPES = ['R&D', 'POC', 'Dashboard', 'Feasibility Check & Sample'] as const;
export const ROLES = ['Developer', 'TL', 'ATL', 'Manager', 'QA', 'QATL', 'Head', 'Admin', 'SuperAdmin', 'Sales', 'Marketing'] as const;
export const QA_OUTCOMES = ['QA Pass', 'QA Fail', 'QA Doubt', 'QA Reject'] as const;

/** Task fields as seen from a domain row (the domain's task is joined as "_task"). */
const taskDims = (prefix: string): Record<string, Dimension> => ({
  tl: { label: 'TL', path: `${prefix}assignedToTL`, kind: 'user', array: true, hint: 'team lead of the task' },
  manager: { label: 'Manager', path: `${prefix}assignedToManager`, kind: 'user', array: true, hint: 'manager of the task' },
  department: {
    label: 'Department', path: `${prefix}department`, kind: 'enum', values: DEPARTMENTS, hint: 'task department',
    synonyms: { 'R&D': ['r&d', 'rnd'], Operations: ['operations', 'ops'] },
  },
  taskType: {
    label: 'Task type', path: `${prefix}taskType`, kind: 'enum', values: TASK_TYPES,
    synonyms: {
      POC: ['poc', 'proof of concept'],
      Dashboard: ['dashboard'],
      'Feasibility Check & Sample': ['feasibility check', 'feasibility sample'],
    },
  },
  industry: { label: 'Industry', path: `${prefix}industryType`, kind: 'enum', hint: 'e.g. E-Commerce, Travel & Tourism' },
});

export const DIMENSIONS: Record<Collection, Record<string, Dimension>> = {
  domains: {
    developer: { label: 'Developer', path: 'developers', kind: 'user', array: true },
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
    ...taskDims('_task.'),
  },
  tasks: {
    project: { label: 'Project', path: '_id', kind: 'task', hint: 'project code like RD-655' },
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
    designation: { label: 'Designation', path: 'designation', kind: 'enum' },
    reportsTo: { label: 'Reports to', path: 'reportingTo', kind: 'user', hint: 'the person they report to' },
    active: { label: 'Active', path: 'isActive', kind: 'bool', hint: 'yes / no' },
  },
  qadatas: {
    qaPerson: { label: 'QA person', path: 'assignedTo', kind: 'user', array: true, hint: 'QA reviewer' },
    qaOutcome: {
      label: 'QA outcome', path: 'qaOutcome', kind: 'enum', values: QA_OUTCOMES,
      synonyms: {
        'QA Pass': ['qa pass', 'passed qa'],
        'QA Fail': ['qa fail', 'failed qa'],
        'QA Doubt': ['qa doubt'],
        'QA Reject': ['qa reject', 'rejected by qa'],
      },
    },
  },
};

export const DATE_FIELDS: Record<Collection, Record<string, DateField>> = {
  domains: {
    taskAssigned: { label: 'task assigned', path: '_task.taskAssignedDate' },
    assigned: { label: 'assigned', path: 'assignDate' },
    developerAssigned: { label: 'developer assigned', path: 'devloperAssignDate' },
    target: { label: 'target date', path: 'targetDate' },
    completed: { label: 'completed', path: 'completeDate' },
    created: { label: 'created', path: 'createdAt' },
  },
  tasks: {
    assigned: { label: 'assigned', path: 'taskAssignedDate' },
    completed: { label: 'completed', path: 'completeDate' },
    created: { label: 'created', path: 'createdAt' },
    raised: { label: 'escalation raised', path: 'escalations.raisedAt' },
  },
  users: {
    created: { label: 'joined', path: 'createdAt' },
  },
  qadatas: {
    submitted: { label: 'submitted for QA', path: 'submittedAt' },
    picked: { label: 'picked for QA', path: 'pickedAt' },
    created: { label: 'created', path: 'createdAt' },
  },
};

/** Every date field id that exists anywhere (the form schema's enum). */
export const ALL_DATE_IDS = [...new Set(Object.values(DATE_FIELDS).flatMap((d) => Object.keys(d)))];
