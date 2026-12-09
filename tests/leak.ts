/**
 * Test questions leaking into what the bot reads: a phrase of a test question copied into a prompt, a catalog note,
 * an alias, a description or a synonym makes that case pass because its words were written in, not because the bot
 * understood it. tests/no-leak.test.ts fails on a new leak; known ones are listed in tests/leak-allow.json, which may
 * only shrink.
 *
 * A leak is a run of n words of a case question (4, or 3 for a question under 8 words) found in a source text, with
 * at least two words that are uncommon among the case questions themselves ("how many domains are" is how people
 * ask, not a leak). What is common is measured from the questions, not listed by hand.
 */
import { existsSync, readFileSync } from 'node:fs';
import { METRICS } from '../src/metrics/catalog.js';
import { DIMENSIONS } from '../src/metrics/dimensions.js';
import { DISTINCT } from '../src/metrics/distinct.js';
import { EXAMPLES_PATH } from '../src/understand/examples.js';
import { readSystemPrompt } from '../src/understand/read.js';
import { pickSystemPrompt } from '../src/understand/understand.js';

export const words = (s: string): string[] => s.toLowerCase().normalize('NFKD').split(/[^\p{L}\p{N}&]+/u).filter(Boolean);

/** Every text the bot reads that a person writes by hand, by a stable name. */
export function leakSources(): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [
    { name: 'prompt:read', text: readSystemPrompt('2000-01-01') },
    { name: 'prompt:pick', text: pickSystemPrompt() },
  ];
  for (const [id, note] of Object.entries(DISTINCT)) out.push({ name: `distinct:${id}`, text: note });
  for (const m of METRICS) {
    out.push({ name: `alias:${m.id}`, text: m.aliases.join(' | ') });
    out.push({ name: `description:${m.id}`, text: m.description });
  }
  for (const [coll, dims] of Object.entries(DIMENSIONS)) {
    for (const [id, d] of Object.entries(dims)) {
      if (d.synonyms) out.push({ name: `synonyms:${coll}.${id}`, text: Object.values(d.synonyms).flat().join(' | ') });
    }
  }
  // Reviewed examples from the chat logs are shown to the model too: one that copies a test question leaks it.
  if (existsSync(EXAMPLES_PATH)) {
    const examples = JSON.parse(readFileSync(EXAMPLES_PATH, 'utf8')) as { id?: string; q?: string }[];
    for (const e of examples) if (e.id && e.q) out.push({ name: `example:${e.id}`, text: e.q });
  }
  return out;
}

/** Words used in more than `share` of the questions: how people ask, not what they ask about. */
export function commonWords(questions: readonly string[], share = 0.04): Set<string> {
  const df = new Map<string, number>();
  for (const q of questions) for (const w of new Set(words(q))) df.set(w, (df.get(w) ?? 0) + 1);
  return new Set([...df].filter(([, n]) => n > questions.length * share).map(([w]) => w));
}

export interface Leak { source: string; caseId: string; phrase: string }
/** One leak as a stable key for the allow-list. */
export const leakKey = (l: Leak): string => `${l.source} | ${l.caseId} | ${l.phrase}`;

export function findLeaks(cases: readonly { id: string; q: string }[], sources = leakSources()): Leak[] {
  const common = commonWords(cases.map((c) => c.q));
  // Phrase boundaries ("a | b", sentence ends) are kept as breaks, so a run never spans two aliases.
  const sourceRuns = sources.map((s) => ({ name: s.name, runs: s.text.split(/[|.;:\n()"]/).map((part) => ` ${words(part).join(' ')} `) }));
  const leaks: Leak[] = [];
  for (const c of cases) {
    const w = words(c.q);
    const n = w.length < 8 ? 3 : 4;
    const seen = new Set<string>();
    for (let i = 0; i + n <= w.length; i++) {
      const gram = w.slice(i, i + n);
      if (gram.filter((x) => !common.has(x)).length < 2) continue;
      const phrase = gram.join(' ');
      for (const s of sourceRuns) {
        const key = `${s.name}|${phrase}`;
        if (seen.has(key)) continue;
        if (s.runs.some((r) => r.includes(` ${phrase} `))) { seen.add(key); leaks.push({ source: s.name, caseId: c.id, phrase }); }
      }
    }
  }
  return leaks;
}
