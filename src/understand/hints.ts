/**
 * What can be recognised in the question without a model: project codes that exist, websites, people's names and
 * dates. Given to the model as hints, and used to check that every person or project in the form was named.
 */
import { DIMENSIONS } from '../metrics/dimensions.js';
import { similarity, type Refs } from '../refs.js';
import { datesIn } from './periods.js';

export interface EnumHint { field: string; value: string; matched: string }
export interface Hints { codes: string[]; sites: string[]; people: string[]; dates: string[]; enums: EnumHint[] }

const STOP = new Set(['task', 'tasks', 'domain', 'domains', 'status', 'team', 'lead', 'open', 'total', 'show', 'give', 'list', 'count', 'many', 'with', 'from', 'what', 'which', 'when', 'pass', 'fail', 'rate', 'person', 'month', 'week']);

const wordsOf = (s: string): string[] => s.toLowerCase().replace(/[^a-z0-9&\s]+/g, ' ').trim().split(/\s+/).filter(Boolean);

/** Recognise enum values in the question by comparing sliding word windows against catalog synonyms using similarity(). */
function enumsIn(question: string): EnumHint[] {
  const qWords = wordsOf(question);
  if (!qWords.length) return [];
  const out: EnumHint[] = [];
  const seen = new Set<string>();
  for (const group of Object.values(DIMENSIONS)) {
    for (const [field, dim] of Object.entries(group)) {
      if (!dim.synonyms) continue;
      for (const [value, phrases] of Object.entries(dim.synonyms)) {
        const key = `${field}=${value}`;
        if (seen.has(key)) continue;
        let hit: string | undefined;
        for (const phrase of [value, ...phrases]) {
          const pWords = wordsOf(phrase);
          if (!pWords.length || pWords.length > qWords.length) continue;
          const pText = pWords.join(' ');
          for (let i = 0; i <= qWords.length - pWords.length; i++) {
            const wText = qWords.slice(i, i + pWords.length).join(' ');
            const ok = pText.length <= 3 ? wText === pText : similarity(wText, pText) >= 0.85;
            if (ok) { hit = wText; break; }
          }
          if (hit) break;
        }
        if (hit) { seen.add(key); out.push({ field, value, matched: hit }); }
      }
    }
  }
  return out;
}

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
  return { codes, sites, people: (full.length ? full : people).slice(0, 8), dates: datesIn(question), enums: enumsIn(question) };
}

export function describeHints(h: Hints): string {
  const parts: string[] = [];
  if (h.codes.length) parts.push(`project codes: ${h.codes.join(', ')}`);
  if (h.sites.length) parts.push(`websites: ${h.sites.join(', ')}`);
  if (h.people.length) parts.push(`people (stored names): ${h.people.join(', ')}`);
  if (h.dates.length) parts.push(`dates: ${h.dates.join(', ')}`);
  if (h.enums.length) parts.push(`values: ${h.enums.map((e) => `"${e.matched}" -> ${e.field}=${e.value}`).join(', ')}`);
  return parts.join('; ');
}
