/**
 * What a model-written pipeline may touch. The privacy allow-list (db/projections.ts) is the single source: only
 * those collections exist for the model, every pipeline starts with a $project of exactly those fields, so a
 * password/credential field can never be read even if the model names it.
 */
import { PROJECTIONS, type CollectionName } from '../db/projections.js';

export const COLLECTIONS = Object.keys(PROJECTIONS) as CollectionName[];
export const isCollection = (c: string): c is CollectionName => (COLLECTIONS as string[]).includes(c);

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
