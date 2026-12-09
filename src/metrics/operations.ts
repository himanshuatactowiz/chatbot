/** Metrics for POCs, domain annotations, activity logs, and KPI targets/snapshots (D:/work/ACT-TMS-Dashboard). */
import type { Metric } from './types.js';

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
