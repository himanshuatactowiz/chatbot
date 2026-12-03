/** Metrics on tasks (one record per project code), escalations and people. */
import type { Metric } from './types.js';

const task = { collection: 'tasks', defaultDate: 'assigned', unit: 'tasks' } as const;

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
    ...task, id: 'open_escalations', label: 'Open escalations', defaultDate: 'raised', unit: 'escalations',
    aliases: ['open escalations', 'escalations open', 'escalations raised', 'escalation list', 'how many escalations'],
    description: 'Escalations stored on tasks with status Open (the Escalations page). Date filter: when the escalation was raised.',
    source: 'backend/controllers/escalationController.js getEscalationList',
    stages: [{ $unwind: '$escalations' }, { $match: { 'escalations.status': 'Open' } }],
  },
  {
    ...task, id: 'resolved_escalations', label: 'Resolved escalations', defaultDate: 'raised', unit: 'escalations',
    aliases: ['resolved escalations', 'closed escalations'],
    description: 'Escalations stored on tasks with status Resolved. Date filter: when the escalation was raised.',
    source: 'backend/controllers/escalationController.js getEscalationList',
    stages: [{ $unwind: '$escalations' }, { $match: { 'escalations.status': 'Resolved' } }],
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
