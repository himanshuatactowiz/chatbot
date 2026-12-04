/**
 * Identifiers written in the question that exist in the database: project codes and website addresses. They are not
 * about what the user means, only which record they name, so a details question can still find its record when the
 * reading left it out.
 */
import type { Refs } from '../refs.js';

export interface Hints { codes: string[]; sites: string[] }

export async function findHints(question: string, refs: Refs): Promise<Hints> {
  return { codes: await refs.codesIn(question), sites: refs.urlsIn(question) };
}
