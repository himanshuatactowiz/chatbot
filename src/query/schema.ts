/**
 * What a model-written pipeline may touch. The privacy allow-list (db/projections.ts) is the single source: only
 * those collections exist for the model, every pipeline starts with a $project of exactly those fields, so a
 * password/credential field can never be read even if the model names it.
 * Field kinds (enum / user id / date…) come from the semantic catalog (analytics/catalog.ts) and drive the
 * validator's repair messages.
 */
import { CATALOG, type EntityDef, type EntityName, type FieldDef } from '../analytics/catalog.js';
import { PROJECTIONS, type CollectionName } from '../db/projections.js';

export const COLLECTIONS = Object.keys(PROJECTIONS) as CollectionName[];
export const isCollection = (c: string): c is CollectionName => (COLLECTIONS as string[]).includes(c);

/** Collection -> semantic entity (for value checks, segments and the live-record rule). */
export const ENTITY_OF: Partial<Record<CollectionName, EntityName>> = Object.fromEntries(
  (Object.entries(CATALOG) as [EntityName, EntityDef][]).map(([e, d]) => [d.collection, e]),
) as Partial<Record<CollectionName, EntityName>>;

/** Readable fields of a collection (dotted paths) plus _id. */
export function allowedPaths(c: CollectionName): string[] {
  return ['_id', ...Object.keys(PROJECTIONS[c])];
}

/** p is readable: an allowed path, inside one (targets.userId), or a parent that only holds allowed children. */
export function isAllowedPath(c: CollectionName, p: string): boolean {
  return allowedPaths(c).some((a) => p === a || p.startsWith(`${a}.`) || a.startsWith(`${p}.`));
}

/** First stage of every pipeline / lookup on `c`: only allow-listed fields exist after it. */
export function projectStage(c: CollectionName): Record<string, unknown> {
  return { $project: { ...PROJECTIONS[c] } };
}

/** Catalog definition of a field, by its stored path ("taskId", "submission.complexity"). */
export function fieldByPath(c: CollectionName, path: string): FieldDef | undefined {
  const e = ENTITY_OF[c];
  if (!e) return undefined;
  return Object.values((CATALOG[e] as EntityDef).fields).find((f) => f.path === path);
}

/** Id fields that are not in the catalog but link collections (shown to the model, checked by the validator). */
export const LINKS: Partial<Record<CollectionName, Record<string, string>>> = {
  domains: { taskId: 'tasks' },
  qadatas: { domainId: 'domains' },
  activitylogs: { taskId: 'tasks' },
  annotationhistories: { annotationId: 'annotations' },
  pocs: { taskId: 'tasks' },
};

/** Short descriptions of collections outside the semantic catalog. */
export const EXTRA_COLLECTIONS: Partial<Record<CollectionName, string>> = {
  teamkpitargets: 'monthly task targets per team lead: month ("YYYY-MM"), targets [{ userId, taskTarget }]',
  kpisnapshots: 'monthly list of KPI-eligible developers: year, month (1-12), eligibleDevIds [user ids], totalEligibleDevs',
  pocs: 'POC project briefs (mostly text; prefer route "rag" for their content)',
  rolepermissions: 'role, permissions [list of permission names]',
  annotationhistories: 'annotationId, action, actionBy (name), actionAt',
  qa_rule_sets: 'feedName, totalColumns, totalRules, rules',
  qa_reports: 'QA file reports: originalName, totalRows, passedRows, failedRows, duplicateRowCount, createdByName, createdAt',
};
