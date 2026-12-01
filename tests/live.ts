/**
 * Expected values in the tests follow the same data-integrity rule as the bot: domains whose task was deleted, and
 * QA records of deleted/orphaned domains, are not live data (QueryEngine.orphans). Wrap a direct Mongo filter with
 * live() before counting so a test's "truth" matches what the app's dashboard shows.
 */
import type { Document } from 'mongodb';
import type { QueryEngine } from '../src/analytics/engine.js';

export function live(engine: QueryEngine, collection: string, filter: Document): Promise<Document> {
  if (collection === 'domains') return engine.live('domains', filter);
  if (collection === 'qadatas') return engine.live('qadatas', filter);
  return Promise.resolve(filter);
}
