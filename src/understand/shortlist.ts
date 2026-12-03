/**
 * Matches the question against every metric's label and aliases, with no model. The best matches are listed first
 * in the prompt ("likely metrics"), so the model mostly confirms a choice instead of searching the whole catalog.
 */
import { METRICS, PAGES } from '../metrics/catalog.js';
import type { Metric, Page } from '../metrics/types.js';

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

/** The dashboard page whose alias appears in the question (longest match), if any. */
export function likelyPage(question: string): { page: Page; alias: string } | undefined {
  const q = norm(question);
  let best: { page: Page; alias: string; len: number } | undefined;
  for (const p of PAGES) {
    for (const alias of [p.label, ...p.aliases]) {
      const a = norm(alias);
      if (a.trim() && q.includes(a) && (!best || a.length > best.len)) best = { page: p, alias, len: a.length };
    }
  }
  return best && { page: best.page, alias: best.alias };
}
