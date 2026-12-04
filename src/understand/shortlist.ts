/**
 * Matches the question against every metric's label and aliases, with no model. The best matches are listed first
 * in the prompt ("likely metrics"), so the model mostly confirms a choice instead of searching the whole catalog.
 */
import type { Config } from '../config.js';
import { embed } from '../llm.js';
import { METRICS } from '../metrics/catalog.js';
import { DIMENSIONS } from '../metrics/dimensions.js';
import type { Metric } from '../metrics/types.js';

const norm = (s: string): string => ` ${s.toLowerCase().replace(/[^a-z0-9&]+/g, ' ').replace(/\s+/g, ' ').trim()} `;

export interface Candidate { metric: Metric; alias: string; score: number }

/** Metrics whose alias appears in the question, longest (most specific) match first. */
export function shortlist(question: string, max = 5): Candidate[] {
  const q = norm(question);
  const out: Candidate[] = [];
  for (const m of METRICS) {
    let best: Candidate | undefined;
    for (const alias of [m.label, ...m.aliases]) {
      const a = norm(alias);
      if (a.trim() && q.includes(a)) {
        const score = a.trim().split(' ').length * 10 + a.length / 10;
        if (!best || score > best.score) best = { metric: m, alias, score };
      }
    }
    if (best) out.push(best);
  }
  // A longer alias that contains a shorter one wins ("submitted delayed" beats "submitted" and "delayed").
  const kept = out.filter((c) => !out.some((o) => o !== c && o.score > c.score && norm(o.alias).includes(norm(c.alias))));
  return kept.sort((a, b) => b.score - a.score).slice(0, max);
}

/** A metric or a computed filter that is close in meaning to the question (no shared words needed). */
export interface Meaning { kind: 'metric' | 'filter'; id: string; label: string; score: number }

interface Entry { kind: Meaning['kind']; id: string; label: string; text: string }

const ENTRIES: Entry[] = [
  ...METRICS.map((m) => ({ kind: 'metric' as const, id: m.id, label: m.label, text: `${m.label}. ${m.aliases.join(', ')}. ${m.description}` })),
  ...Object.entries(DIMENSIONS.domains).filter(([, d]) => d.compute).map(([id, d]) => ({
    kind: 'filter' as const, id, label: d.label, text: `${d.label}. ${Object.values(d.synonyms ?? {}).flat().join(', ')}. ${d.rule ?? d.hint ?? ''}`,
  })),
];

let vectors: Promise<number[][]> | undefined;

const dot = (a: number[], b: number[]): number => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);

/**
 * Metrics and computed filters closest in meaning to the question, by embedding similarity (vectors are unit
 * length, so the dot product is the cosine). The catalog is embedded once per process. Used only when no alias
 * matches, so most questions never wait for it; any embedding error returns nothing.
 */
export async function semanticShortlist(cfg: Config, question: string, max = 3): Promise<Meaning[]> {
  try {
    vectors ??= embed(cfg, ENTRIES.map((e) => e.text), 'document');
    const [all, [q]] = await Promise.all([vectors, embed(cfg, [question], 'query')]);
    if (!q) return [];
    return ENTRIES.map((e, i) => ({ kind: e.kind, id: e.id, label: e.label, score: dot(q, all[i] ?? []) }))
      .filter((m) => m.score >= cfg.minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, max);
  } catch {
    vectors = undefined;
    return [];
  }
}
