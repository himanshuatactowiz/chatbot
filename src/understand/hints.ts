/**
 * What can be recognised in the question without a model: project codes that exist, websites, people's names and
 * dates. Given to the model as hints, and used to check that every person or project in the form was named.
 */
import type { Refs } from '../refs.js';
import { datesIn } from './periods.js';

export interface Hints { codes: string[]; sites: string[]; people: string[]; dates: string[] }

const STOP = new Set(['task', 'tasks', 'domain', 'domains', 'status', 'team', 'lead', 'open', 'total', 'show', 'give', 'list', 'count', 'many', 'with', 'from', 'what', 'which', 'when', 'pass', 'fail', 'rate', 'person', 'month', 'week']);

export async function findHints(question: string, refs: Refs): Promise<Hints> {
  const codes = await refs.codesIn(question);
  const sites = refs.urlsIn(question);
  const words = new Set(question.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3 && !STOP.has(w)));
  const lower = question.toLowerCase();
  const people = (await refs.people())
    .filter((p) => lower.includes(p.name.toLowerCase()) || p.name.toLowerCase().split(/\s+/).some((w) => w.length >= 3 && words.has(w)))
    .map((p) => p.name);
  // A full name written in the question hides other people who only share a first name.
  const full = people.filter((n) => lower.includes(n.toLowerCase()));
  return { codes, sites, people: (full.length ? full : people).slice(0, 8), dates: datesIn(question) };
}

export function describeHints(h: Hints): string {
  const parts: string[] = [];
  if (h.codes.length) parts.push(`project codes: ${h.codes.join(', ')}`);
  if (h.sites.length) parts.push(`websites: ${h.sites.join(', ')}`);
  if (h.people.length) parts.push(`people (stored names): ${h.people.join(', ')}`);
  if (h.dates.length) parts.push(`dates: ${h.dates.join(', ')}`);
  return parts.join('; ');
}
