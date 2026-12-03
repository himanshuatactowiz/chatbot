/**
 * ALLOW-LIST projections. Only the fields listed here are ever read from MongoDB.
 * Deliberately absent (sensitive): users.password / originalPassword / resetPassword* / slackId /
 * phoneNumber / kekaId / email, domains.submission.credentials, file paths, URLs, qa_reports.results.
 */
export type Projection = Record<string, 1>;

const p = (...fields: string[]): Projection => Object.fromEntries(fields.map((f) => [f, 1 as const]));

export const PROJECTIONS = {
  users: p('name', 'department', 'designation', 'role', 'reportingTo', 'isActive', 'createdAt'),
  tasks: p(
    'title', 'projectCode', 'department', 'assignedBy', 'assignedTo', 'assignedToTL', 'assignedToManager',
    'description', 'taskAssignedDate', 'completeDate', 'typeOfDelivery', 'frequency', 'RPM', 'taskType',
    'industryType', 'deliveryStartDate', 'deliveryEndDate', 'tlApproved', 'managerApproved', 'reopenCount',
    'escalationCount', 'domains', 'expectedDeliveryCount', 'sampleFileRequired', 'requiredValumeOfSampleFile',
    'oputputFormat', 'mandatoryFields', 'optionalFields', 'reopenReference.taskId', 'reopenReference.projectCode',
    'escalations.status', 'escalations.domainIds', 'escalations.raisedAt', 'escalations.title', 'escalations.raisedBy',
    'createdAt', 'updatedAt',
  ),
  domains: p(
    'taskId', 'name', 'status', 'typeOfPlatform', 'Region', 'developers', 'assignDate', 'targetDate', 'completeDate',
    'rejectDomainCount', 'delayedCount', 'inRDCount', 'qaSkipped', 'rejectReasons', 'domainRemarks',
    'submission.complexity', 'submission.feasible', 'submission.approxVolume', 'submission.method',
    'submission.country', 'submission.platform', 'submission.userLogin', 'submission.partialFeasible', 'submission.feasibilityCategory',
    'rejectHistory.developerId', 'rejectHistory.count', 'postedAt',
    'terminatedReason', 'feasibilityCategory', 'reopenReason', 'salesOutcome', 'postedToClient',
    'deliveredCount', 'escalationCount', 'delayRemarks', 'totalHoldDurationMs', 'oldTargetDate',
    'lastDelayedTargetDate', 'onHoldAt', 'reopenedAt', 'devloperAssignDate', 'previousStatus', 'onHoldReason',
    'reopenedFrom', 'reopenedTo', 'previousSubmittedInfo.name', 'qaData', 'qaDataHistory', 'createdAt', 'updatedAt',
  ),
  qadatas: p(
    'domainId', 'qaOutcome', 'qaFailCount', 'qaAttemptCount', 'totalQATimeMs', 'submittedBy', 'assignedTo',
    'submittedAt', 'pickedAt', 'round', 'qaFailRemark', 'timeLogs.qaPersonName', 'qaErrors.headerName',
    'qaErrors.errorType', 'qaErrors.errorStatus', 'createdAt', 'updatedAt',
  ),
  activitylogs: p('taskId', 'domainName', 'action', 'changedBy', 'role', 'timestamp'),
  annotations: p(
    'domainName', 'region', 'assignDate', 'completeDate', 'complexity', 'totalRequest', 'totalCredit',
    'proxyDetailes.totalRequest', 'proxyDetailes.totalCredit', 'version', 'tl', 'scopes', 'updatedAt',
  ),
  annotationhistories: p('annotationId', 'action', 'actionBy', 'actionAt'),
  pocs: p(
    'taskId', 'projectName', 'date', 'asignedBy', 'PurposeOftheProject', 'ProjectCode', 'RecordCount', 'Industry',
    'ClientGeography', 'TargetWebsite', 'LocationCoverage', 'InputParameter', 'ScopeOfData', 'OutputFormat',
    'OutputDeliveryMode', 'Frequency', 'Timeline', 'AdditionalNotes', 'MandatoryFields.fieldName',
    'MandatoryFields.description', 'updatedAt',
  ),
  rolepermissions: p('role', 'permissions', 'updatedAt'),
  teamkpitargets: p('month', 'targets', 'updatedAt'),
  kpisnapshots: p('month', 'year', 'totalEligibleDevs', 'eligibleDevIds', 'updatedAt'),
  qa_rule_sets: p('feedName', 'totalColumns', 'totalRules', 'rules', 'updatedAt'),
  qa_reports: p(
    'originalName', 'createdAt', 'totalRows', 'passedRows', 'failedRows', 'duplicateRowCount', 'summary',
    'createdByName', 'isMultiSheet', 'updatedAt',
  ),
} as const satisfies Record<string, Projection>;

export type CollectionName = keyof typeof PROJECTIONS;
