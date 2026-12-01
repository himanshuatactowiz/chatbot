/**
 * Semantic layer: what the data MEANS — entities, their fields (from analytics/catalog.ts), how entities link,
 * and the business definitions (segments, metrics). The model writes query specs against this; the compiler
 * turns specs into Mongo. Nothing here is a keyword route: these are definitions the model can combine freely.
 */
import type { Document } from 'mongodb';
import { CATALOG, ENTITY_NAMES, type EntityDef, type EntityName, type FieldDef } from '../analytics/catalog.js';
import { GLOSSARY } from '../analytics/glossary.js';
import { CONCEPTS, FINISHED_DOMAIN_STATUSES } from '../analytics/concepts.js';

export type { EntityName, FieldDef };
export { ENTITY_NAMES };

/**
 * A link from one entity to another.
 *  - local:   this entity holds the other's _id (domains.taskId -> tasks)        "many to one"
 *  - foreign: the other entity holds this one's _id (tasks <- domains.taskId)     "one to many"
 */
export type Relation = { entity: EntityName; local: string; description: string } | { entity: EntityName; foreign: string; description: string };

export interface EntityMeta {
  description: string;
  /** Field shown first when listing records. */
  display: string;
  /** Default columns for lists. */
  listFields: string[];
  relations: Record<string, Relation>;
}

export const ENTITIES: Record<EntityName, EntityMeta> = {
  tasks: {
    description: 'Client projects/requests, one per project code (RD-…, OPS-…). Tasks have NO status: status is per domain.',
    display: 'projectCode', listFields: ['projectCode', 'title', 'department', 'taskType', 'taskAssignedDate'],
    relations: { domains: { entity: 'domains', foreign: 'taskId', description: 'websites under the task' }, activity: { entity: 'activity', foreign: 'taskId', description: 'audit log of the task' } },
  },
  domains: {
    description: 'Websites/targets under a task — the main unit of work. Has status, region, platform, developers, dates and counters.',
    display: 'name', listFields: ['projectCode', 'name', 'status', 'developers', 'targetDate'],
    relations: { task: { entity: 'tasks', local: 'taskId', description: 'the parent task' }, qa: { entity: 'qa', foreign: 'domainId', description: 'QA review records of the domain' } },
  },
  users: {
    description: 'Employees: developers, QA, team leads (TL/ATL), managers, sales, admins.',
    display: 'name', listFields: ['name', 'role', 'department', 'designation', 'isActive'],
    relations: {},
  },
  qa: {
    description: 'QA review records, one per domain submission, with outcome (QA Pass / QA Fail / QA Doubt, null = pending) and QA time.',
    display: 'qaOutcome', listFields: ['qaOutcome', 'submittedBy', 'qaPerson', 'submittedAt', 'round'],
    relations: { domain: { entity: 'domains', local: 'domainId', description: 'the reviewed domain' } },
  },
  annotations: {
    description: 'Per-website scraping annotations: complexity, region, requests and proxy credits.',
    display: 'domainName', listFields: ['domainName', 'region', 'complexity', 'totalRequest', 'totalCredit'],
    relations: {},
  },
  activity: {
    description: 'Audit trail: who did what action on which task/domain and when.',
    display: 'action', listFields: ['timestamp', 'projectCode', 'action', 'changedBy', 'role'],
    relations: { task: { entity: 'tasks', local: 'taskId', description: 'the task acted on' } },
  },
};

/** Named reusable filters (business definitions). `now` is passed in so "overdue" is evaluated at query time. */
export interface Segment {
  entity: EntityName;
  description: string;
  /** Fields the segment already constrains (so the checker doesn't add a duplicate filter for them). */
  fields: string[];
  match: (now: Date) => Document;
}
export const SEGMENTS: Record<string, Segment> = {
  open_domain: { entity: 'domains', fields: ['status'], description: 'domain still open (status not submitted/Terminated)', match: () => ({ status: { $nin: [...FINISHED_DOMAIN_STATUSES] } }) },
  finished_domain: { entity: 'domains', fields: ['status'], description: 'domain finished (submitted or Terminated)', match: () => ({ status: { $in: [...FINISHED_DOMAIN_STATUSES] } }) },
  overdue: { entity: 'domains', fields: ['status', 'targetDate'], description: 'overdue / late: still open and target date passed', match: (now) => ({ status: { $nin: [...FINISHED_DOMAIN_STATUSES] }, targetDate: { $lt: now, $ne: null } }) },
  under_development: { entity: 'domains', fields: ['status'], description: 'under development / in progress (status Under-Development or in-progress)', match: () => ({ status: { $in: CONCEPTS['status']?.[0]?.values ?? [] } }) },
  delayed_ever: { entity: 'domains', fields: ['delayedCount'], description: 'delayed at least once (delayedCount > 0), whatever the current status', match: () => ({ delayedCount: { $gt: 0 } }) },
  rejected_ever: { entity: 'domains', fields: ['rejectDomainCount'], description: 'rejected at least once (rejectDomainCount > 0)', match: () => ({ rejectDomainCount: { $gt: 0 } }) },
  completed_task: { entity: 'tasks', fields: ['completeDate'], description: 'task completed (has a completion date)', match: () => ({ completeDate: { $ne: null } }) },
  open_task: { entity: 'tasks', fields: ['completeDate'], description: 'task not completed yet (no completion date)', match: () => ({ completeDate: null }) },
  active_user: { entity: 'users', fields: ['isActive'], description: 'active employee', match: () => ({ isActive: true }) },
  qa_pending: { entity: 'qa', fields: ['qaOutcome'], description: 'QA review not decided yet (no outcome)', match: () => ({ qaOutcome: null }) },
};

/** Named metrics: computed values the model can ask for instead of a plain count/sum. */
export interface Metric { entity: EntityName; description: string; accumulators: Document; finalize: (g: Document) => number | null }
export const METRICS: Record<string, Metric> = {
  qa_pass_rate: {
    entity: 'qa', description: 'QA pass rate % = passed / (passed + failed + doubt); pending excluded',
    accumulators: { pass: { $sum: { $cond: [{ $eq: ['$qaOutcome', 'QA Pass'] }, 1, 0] } }, decided: { $sum: { $cond: [{ $in: ['$qaOutcome', ['QA Pass', 'QA Fail', 'QA Doubt']] }, 1, 0] } } },
    finalize: (g) => (Number(g['decided']) ? Math.round((Number(g['pass']) / Number(g['decided'])) * 1000) / 10 : null),
  },
  avg_qa_minutes: {
    entity: 'qa', description: 'average QA time in minutes',
    accumulators: { ms: { $avg: '$totalQATimeMs' } },
    finalize: (g) => (typeof g['ms'] === 'number' ? Math.round(g['ms'] / 60000) : null),
  },
  avg_delays: {
    entity: 'domains', description: 'average number of delays per domain',
    accumulators: { v: { $avg: '$delayedCount' } },
    finalize: (g) => (typeof g['v'] === 'number' ? Math.round(g['v'] * 100) / 100 : null),
  },
};

export const fieldsOf = (e: EntityName): Record<string, FieldDef> => (CATALOG[e] as EntityDef).fields;
export const collectionOf = (e: EntityName): string => (CATALOG[e] as EntityDef).collection;

/** Compact schema text for the prompt. `focus` limits it to the entities the question is about (schema pruning). */
export function describeModel(focus: EntityName[] = ENTITY_NAMES, valueHints: Record<string, string[]> = {}): string {
  const lines: string[] = [];
  for (const e of focus) {
    const meta = ENTITIES[e];
    const fields = Object.entries(fieldsOf(e)).map(([name, d]) => {
      const vals = valueHints[`${e}.${name}`];
      return `${name}(${d.kind}${vals?.length ? `: ${vals.slice(0, 12).join(' | ')}` : ''})`;
    });
    const rels = Object.entries(meta.relations).map(([r, rel]) => `${r} -> ${rel.entity} (${rel.description})`);
    lines.push(`${e}: ${meta.description}\n  fields: ${fields.join(', ')}${rels.length ? `\n  links (use "${Object.keys(meta.relations)[0]}.<field>"): ${rels.join('; ')}` : ''}`);
  }
  return lines.join('\n');
}

export function describeDefinitions(focus: EntityName[] = ENTITY_NAMES): string {
  const segs = Object.entries(SEGMENTS).filter(([, s]) => focus.includes(s.entity)).map(([k, s]) => `${k} (${s.entity}): ${s.description}`);
  const mets = Object.entries(METRICS).filter(([, m]) => focus.includes(m.entity)).map(([k, m]) => `${k} (${m.entity}): ${m.description}`);
  return `segments: ${segs.join('; ')}\nmetrics: ${mets.join('; ') || 'none'}`;
}

/** Synonyms for values, used in the prompt as hints ("under development" -> Under-Development + in-progress). */
export function valueSynonyms(path: string): Record<string, string[]> { return GLOSSARY[path] ?? {}; }
