/**
 * Expected values in the tests follow the same data rule as the bot and the dashboard: domains whose task was
 * deleted, and QA records of such domains, are not live data. Wrap a direct Mongo filter with live() before counting.
 */
import type { Document } from 'mongodb';
import type { Refs } from '../src/refs.js';

export async function live(refs: Refs, collection: string, filter: Document): Promise<Document> {
  const clause = await refs.liveClause(collection);
  if (!clause) return filter;
  return Object.keys(filter).length ? { $and: [filter, clause] } : clause;
}
