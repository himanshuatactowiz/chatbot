/** Metrics on tasks (one record per project code), escalations and people. */
import { ROLES } from './dimensions.js';
import type { Dimension, Metric } from './types.js';

const task = { collection: 'tasks', defaultDate: 'assigned', unit: 'tasks' } as const;

const ESCALATION_DIMS: Record<string, Dimension> = {
  escalationScope: { label: 'Escalation scope', path: 'escalations.scope', kind: 'enum', values: ['domain', 'task'] },
  escalationStatus: { label: 'Escalation status', path: 'escalations.status', kind: 'enum', values: ['Open', 'Resolved'] },
  responsiblePerson: { label: 'Responsible person', path: 'escalations.responsiblePerson', kind: 'user' },
  escalationAssignee: { label: 'Escalation assignee', path: 'escalations.assignedTo', kind: 'user' },
  raisedBy: { label: 'Raised by', path: 'escalations.raisedById', kind: 'user' },
  raisedByRole: { label: 'Raised by role', path: 'escalations.raisedByRole', kind: 'enum', values: ROLES },
};

export const TASK_METRICS: Metric[] = [
  {
    ...task, id: 'tasks', label: 'Tasks (projects)',
    aliases: ['total tasks', 'total task', 'all tasks', 'projects', 'project codes', 'tasks per department', 'r&d tasks', 'poc tasks', 'dashboard tasks', 'operations projects', 'tasks assigned', 'tasks created'],
    description: 'Task records (one per project code), R&D and Operations. Date filter: the task assign date (the task page filter) unless another date is named.',
    source: 'tasks collection',
    stages: [],
  },
  {
    ...task, id: 'tasks_completed', label: 'Completed tasks',
    aliases: ['completed tasks', 'tasks completed', 'finished tasks', 'tasks with completion date'],
    description: 'Tasks with a completion date.',
    source: 'tasks.completeDate',
    stages: [{ $match: { completeDate: { $ne: null } } }],
  },
  {
    ...task, id: 'tasks_not_completed', label: 'Tasks not completed',
    aliases: ['tasks not completed', 'not completed yet', 'incomplete tasks', 'tasks without completion date'],
    description: 'Tasks without a completion date.',
    source: 'tasks.completeDate',
    stages: [{ $match: { completeDate: null } }],
  },
  {
    ...task, id: 'unassigned_tl', label: 'Tasks without TL',
    aliases: ['unassigned tl', 'no tl assigned', 'tasks without tl', 'tl not assigned'],
    description: 'Tasks with no team lead assigned yet (assignedToTL is empty).',
    source: 'backend/models/Task.js assignedToTL',
    stages: [{ $match: { 'assignedToTL.0': { $exists: false } } }],
  },
  {
    ...task, id: 'pending_tl_approval', label: 'Tasks pending TL approval',
    aliases: ['pending tl approval', 'not tl approved', 'awaiting tl approval', 'tl approval pending'],
    description: 'Tasks where TL approval is still false.',
    source: 'backend/models/Task.js tlApproved',
    stages: [{ $match: { tlApproved: { $ne: true } } }],
  },
  {
    ...task, id: 'pending_manager_approval', label: 'Tasks pending manager approval',
    aliases: ['pending manager approval', 'not manager approved', 'awaiting manager approval', 'manager approval pending'],
    description: 'Tasks approved by TL but not yet approved by Manager.',
    source: 'backend/models/Task.js managerApproved',
    stages: [{ $match: { tlApproved: true, managerApproved: { $ne: true } } }],
  },
  {
    ...task, id: 'reopened_tasks', label: 'Reopened tasks',
    aliases: ['reopened projects', 'tasks with reopens', 'tasks created by reopen'],
    description: 'Tasks that have been reopened (reopenCount > 0) or were created from a reopen.',
    source: 'backend/models/Task.js reopenCount / reopenReference',
    stages: [{ $match: { $or: [{ reopenCount: { $gt: 0 } }, { 'reopenReference.taskId': { $ne: null } }] } }],
  },
  {
    ...task, id: 'open_escalations', label: 'Open escalations', defaultDate: 'raised', unit: 'escalations',
    aliases: ['open escalations', 'escalations open', 'escalations raised', 'escalation list', 'how many escalations'],
    description: 'Escalations stored on tasks with status Open (the Escalations page). Date filter: when the escalation was raised.',
    source: 'backend/controllers/escalationController.js getEscalationList',
    stages: [{ $unwind: '$escalations' }, { $match: { 'escalations.status': 'Open' } }],
    extraDims: ESCALATION_DIMS,
  },
  {
    ...task, id: 'resolved_escalations', label: 'Resolved escalations', defaultDate: 'raised', unit: 'escalations',
    aliases: ['resolved escalations', 'closed escalations'],
    description: 'Escalations stored on tasks with status Resolved. Date filter: when the escalation was raised.',
    source: 'backend/controllers/escalationController.js getEscalationList',
    stages: [{ $unwind: '$escalations' }, { $match: { 'escalations.status': 'Resolved' } }],
    extraDims: ESCALATION_DIMS,
  },
  {
    ...task, id: 'all_escalations', label: 'All escalations', defaultDate: 'raised', unit: 'escalations',
    aliases: ['all escalations', 'total escalations', 'escalations per scope', 'escalations by status'],
    description: 'All escalations (Open and Resolved) stored on tasks.',
    source: 'backend/models/Escalation.js',
    stages: [{ $unwind: '$escalations' }],
    measures: [
      { id: 'open', label: 'Open', when: { $eq: ['$escalations.status', 'Open'] } },
      { id: 'resolved', label: 'Resolved', when: { $eq: ['$escalations.status', 'Resolved'] } },
    ],
    extraDims: ESCALATION_DIMS,
  },
];

export const USER_METRICS: Metric[] = [
  {
    collection: 'users', defaultDate: 'created', unit: 'people', id: 'people', label: 'People',
    aliases: ['people', 'users', 'employees', 'team members', 'developers', 'team leads', 'qa people', 'reports to', 'who reports'],
    description: 'User accounts (active and inactive unless "active" is asked). Filter by role, designation, who they report to, or active.',
    source: 'users collection',
    stages: [],
  },
];
