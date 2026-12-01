/**
 * Field catalog = the ONLY fields the analytics tools can filter / group / aggregate on.
 * Sensitive fields (passwords, credentials, urls, paths) are intentionally not listed.
 */
export type FieldKind =
  | 'string'    // free text; eq = case-insensitive exact, contains = substring
  | 'enum'      // low-cardinality string; values are validated against real distinct values
  | 'number'
  | 'boolean'
  | 'date'
  | 'user'      // ObjectId (or array of them) referencing users; filter value = person NAME
  | 'taskcode'; // virtual: project code (e.g. RD-001) that resolves to the parent task(s)

export interface FieldDef {
  /** Mongo path */
  path: string;
  kind: FieldKind;
  description: string;
  /** Array to $unwind before grouping on this field (e.g. "timeLogs" for timeLogs.qaPersonName). */
  unwind?: string;
}

export interface EntityDef {
  collection: string;
  description: string;
  /** Field that links to tasks._id (used by `taskcode` fields). */
  taskLink?: string;
  fields: Record<string, FieldDef>;
}

const f = (path: string, kind: FieldKind, description: string, unwind?: string): FieldDef => ({ path, kind, description, ...(unwind ? { unwind } : {}) });

export const CATALOG = {
  tasks: {
    collection: 'tasks',
    description: 'Project/task requests (one per project code)',
    fields: {
      projectCode: f('projectCode', 'string', 'Project code like RD-001'),
      title: f('title', 'string', 'Task title'),
      department: f('department', 'enum', 'R&D or Operations'),
      taskType: f('taskType', 'enum', 'Feasibility Check & Sample / R&D / POC / Dashboard'),
      industryType: f('industryType', 'enum', 'Industry e.g. E-Commerce'),
      typeOfDelivery: f('typeOfDelivery', 'enum', 'api / data as a service / both / Dashboard'),
      frequency: f('frequency', 'enum', 'Delivery frequency (Daily, Weekly, Once-Off…)'),
      assignedBy: f('assignedBy', 'user', 'Person who created/assigned the task'),
      assignedToTL: f('assignedToTL', 'user', 'Team lead(s) assigned'),
      assignedTo: f('assignedTo', 'user', 'Developer(s) assigned at task level'),
      assignedToManager: f('assignedToManager', 'user', 'Manager(s) assigned'),
      taskAssignedDate: f('taskAssignedDate', 'date', 'Date the task was assigned'),
      completeDate: f('completeDate', 'date', 'Completion date'),
      createdAt: f('createdAt', 'date', 'Record creation date'),
      reopenCount: f('reopenCount', 'number', 'Times reopened'),
      escalationCount: f('escalationCount', 'number', 'Escalations'),
      tlApproved: f('tlApproved', 'boolean', 'Approved by team lead'),
      managerApproved: f('managerApproved', 'boolean', 'Approved by manager'),
    },
  },
  domains: {
    collection: 'domains',
    description: 'Websites/targets under a task (the main unit of work)',
    taskLink: 'taskId',
    fields: {
      name: f('name', 'string', 'Website / domain name or URL'),
      projectCode: f('taskId', 'taskcode', 'Project code of the parent task'),
      status: f('status', 'enum', 'submitted, Terminated, in-R&D, Under-Development, On-Hold, pending, QA Fail…'),
      Region: f('Region', 'enum', 'Country/region'),
      typeOfPlatform: f('typeOfPlatform', 'enum', 'web / app / both (app & web)'),
      developers: f('developers', 'user', 'Developers working on the domain'),
      assignDate: f('assignDate', 'date', 'Date assigned'),
      targetDate: f('targetDate', 'date', 'Target/deadline date'),
      completeDate: f('completeDate', 'date', 'Completion date'),
      createdAt: f('createdAt', 'date', 'Record creation date'),
      delayedCount: f('delayedCount', 'number', 'Times delayed'),
      rejectDomainCount: f('rejectDomainCount', 'number', 'Times rejected'),
      inRDCount: f('inRDCount', 'number', 'Times moved to R&D'),
      deliveredCount: f('deliveredCount', 'number', 'Deliveries made'),
      escalationCount: f('escalationCount', 'number', 'Escalations on this domain'),
      salesOutcome: f('salesOutcome', 'enum', 'In discussion / Lost / Project on board…'),
      feasibilityCategory: f('feasibilityCategory', 'enum', 'Technical Issues / Client Requirement'),
      complexity: f('submission.complexity', 'enum', 'Complexity from developer submission'),
      qaSkipped: f('qaSkipped', 'boolean', 'QA was skipped'),
      postedToClient: f('postedToClient', 'boolean', 'Posted to client'),
      terminatedReason: f('terminatedReason', 'string', 'Why it was terminated'),
    },
  },
  users: {
    collection: 'users',
    description: 'People / employees',
    fields: {
      name: f('name', 'string', 'Full name'),
      role: f('role', 'enum', 'Developer, QA, TL, ATL, Manager, Sales, Admin, Head…'),
      department: f('department', 'enum', 'Operations, R&D, Sales…'),
      designation: f('designation', 'enum', 'Job title'),
      isActive: f('isActive', 'boolean', 'Active employee'),
      reportingTo: f('reportingTo', 'user', 'Manager(s) the person reports to'),
      createdAt: f('createdAt', 'date', 'Account creation date'),
    },
  },
  qa: {
    collection: 'qadatas',
    description: 'QA review cycles per domain',
    fields: {
      qaOutcome: f('qaOutcome', 'enum', 'QA Pass / QA Fail / QA Doubt (null = pending)'),
      qaFailCount: f('qaFailCount', 'number', 'Number of QA failures'),
      qaAttemptCount: f('qaAttemptCount', 'number', 'QA attempts'),
      totalQATimeMs: f('totalQATimeMs', 'number', 'Total QA time in milliseconds'),
      submittedBy: f('submittedBy', 'user', 'Developer who submitted to QA'),
      assignedTo: f('assignedTo', 'user', 'QA person(s) assigned'),
      submittedAt: f('submittedAt', 'date', 'Submitted to QA date'),
      round: f('round', 'number', 'QA round'),
      qaPerson: f('timeLogs.qaPersonName', 'string', 'Name of the QA person who reviewed (per QA cycle)', 'timeLogs'),
      createdAt: f('createdAt', 'date', 'Record creation date'),
    },
  },
  annotations: {
    collection: 'annotations',
    description: 'Per-domain scraping annotations',
    fields: {
      domainName: f('domainName', 'string', 'Website'),
      region: f('region', 'enum', 'Country/region'),
      complexity: f('complexity', 'enum', 'Low / Medium / High'),
      totalRequest: f('totalRequest', 'number', 'Total requests'),
      totalCredit: f('totalCredit', 'number', 'Total proxy credit'),
      assignDate: f('assignDate', 'date', 'Assigned date'),
      completeDate: f('completeDate', 'date', 'Completed date'),
    },
  },
  activity: {
    collection: 'activitylogs',
    description: 'Audit trail of actions on tasks/domains',
    taskLink: 'taskId',
    fields: {
      projectCode: f('taskId', 'taskcode', 'Project code of the task'),
      action: f('action', 'string', 'Action text, e.g. "Task Created", "QA Passed" (use contains)'),
      changedBy: f('changedBy', 'string', 'Name of person who did it'),
      role: f('role', 'enum', 'Role of that person'),
      domainName: f('domainName', 'string', 'Domain affected'),
      timestamp: f('timestamp', 'date', 'When it happened'),
    },
  },
} as const satisfies Record<string, EntityDef>;

export type EntityName = keyof typeof CATALOG;
export const ENTITY_NAMES = Object.keys(CATALOG) as [EntityName, ...EntityName[]];

export function entityDef(name: EntityName): EntityDef {
  return CATALOG[name];
}

export function describeCatalog(): string {
  return ENTITY_NAMES.map((e) => {
    const def = CATALOG[e] as EntityDef;
    return `${e}: ${Object.keys(def.fields).join(', ')}`;
  }).join('\n');
}
