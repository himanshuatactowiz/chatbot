import { loadConfig } from '../config/loader.js';
import { embedDocuments, embedQuery } from '../llm/ollama.js';

export interface Candidate { label: string; text: string }
export interface Ranked { label: string; score: number }

/**
 * Embedding-based matching of a short phrase against a short list of candidates (enum values, field names).
 * Candidate vectors are computed once per list and cached; failures (e.g. Ollama down) just return no matches.
 */
export class SemanticMatcher {
  private readonly cache = new Map<string, { labels: string[]; vectors: number[][] }>();

  clear(): void {
    this.cache.clear();
  }

  async rank(key: string, candidates: Candidate[], query: string): Promise<Ranked[]> {
    if (!candidates.length) return [];
    try {
      const cfg = loadConfig();
      const cacheKey = `${cfg.embedModel}|${key}`;
      let entry = this.cache.get(cacheKey);
      if (!entry) {
        entry = { labels: candidates.map((c) => c.label), vectors: await embedDocuments(cfg, candidates.map((c) => c.text)) };
        this.cache.set(cacheKey, entry);
      }
      const q = await embedQuery(cfg, query);
      return entry.labels
        .map((label, i) => ({ label, score: dot(entry.vectors[i] ?? [], q) }))
        .sort((a, b) => b.score - a.score);
    } catch {
      return [];
    }
  }
}

function dot(a: readonly number[], b: readonly number[]): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += (a[i] as number) * (b[i] as number);
  return s;
}

/** Accept the best match only if it is clearly good and clearly ahead of the runner-up. */
export function confident(ranked: Ranked[], minScore = 0.62, margin = 0.02): Ranked | undefined {
  const [first, second] = ranked;
  if (!first || first.score < minScore) return undefined;
  if (second && first.score - second.score < margin) return undefined;
  return first;
}
