/**
 * Verified examples (question -> plan) in config/examples.json. The most similar ones are put in the prompt
 * (dynamic few-shot), so the model copies a proven pattern instead of guessing. Reviewers add examples by marking
 * question-bank rows as correct (tests/promote-examples.ts): the bot improves without code changes.
 *
 * Example vectors are cached on disk (data/example-embeddings.json), keyed by embedding model + a hash of each
 * question: a restart embeds nothing, and editing examples.json only embeds the new/changed questions. Changing
 * the embedding model discards the cache (vectors of different models are not comparable).
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { ModelConfig } from '../config/schema.js';
import { embedDocuments, embedQuery } from '../llm/ollama.js';
import { timed } from '../perf/metrics.js';
import { sha256 } from '../util.js';
import { PlanSchema, type Plan } from './spec.js';

export const EXAMPLES_PATH = resolve(process.cwd(), 'config', 'examples.json');
export const EXAMPLE_VECTORS_PATH = resolve(process.cwd(), 'data', 'example-embeddings.json');

export interface Example { q: string; plan: Plan }
export interface ScoredExample extends Example { score: number }

interface VectorFile { version: 1; embedModel: string; vectors: Record<string, number[]> }

function readVectorFile(model: string): Record<string, number[]> {
  try {
    if (!existsSync(EXAMPLE_VECTORS_PATH)) return {};
    const f = JSON.parse(readFileSync(EXAMPLE_VECTORS_PATH, 'utf8')) as VectorFile;
    return f.version === 1 && f.embedModel === model ? f.vectors : {};
  } catch { return {}; }
}

function writeVectorFile(model: string, vectors: Record<string, number[]>): void {
  try {
    mkdirSync(dirname(EXAMPLE_VECTORS_PATH), { recursive: true });
    writeFileSync(EXAMPLE_VECTORS_PATH, JSON.stringify({ version: 1, embedModel: model, vectors } satisfies VectorFile), 'utf8');
  } catch { /* a cache: failing to write it only costs time */ }
}

export class ExampleStore {
  private cache: { mtime: number; model: string; items: Example[]; vectors: number[][] } | undefined;
  private loading: Promise<NonNullable<ExampleStore['cache']>> | undefined;

  /** Valid examples from disk (invalid ones are skipped so one bad edit can't break the bot). */
  load(): Example[] {
    try {
      const raw = JSON.parse(readFileSync(EXAMPLES_PATH, 'utf8')) as { q?: unknown; plan?: unknown }[];
      return raw.flatMap((r) => {
        const p = PlanSchema.safeParse(r.plan);
        return typeof r.q === 'string' && p.success ? [{ q: r.q, plan: p.data }] : [];
      });
    } catch { return []; }
  }

  private async ensure(cfg: ModelConfig): Promise<NonNullable<ExampleStore['cache']>> {
    let mtime = 0;
    try { mtime = statSync(EXAMPLES_PATH).mtimeMs; } catch { /* no file */ }
    if (this.cache && this.cache.mtime === mtime && this.cache.model === cfg.embedModel) return this.cache;
    // Concurrent questions during a (re)load share one load.
    this.loading ??= this.build(cfg, mtime).finally(() => { this.loading = undefined; });
    return this.loading;
  }

  private async build(cfg: ModelConfig, mtime: number): Promise<NonNullable<ExampleStore['cache']>> {
    const items = this.load();
    const stored = readVectorFile(cfg.embedModel);
    const keys = items.map((e) => sha256(e.q));
    const missing = [...new Set(keys.filter((k) => !stored[k]))];
    if (missing.length) {
      const texts = missing.map((k) => (items[keys.indexOf(k)] as Example).q);
      const vecs = await embedDocuments(cfg, texts);
      missing.forEach((k, i) => { stored[k] = vecs[i] as number[]; });
    }
    // Keep only vectors of current examples (removed examples don't accumulate).
    const kept = Object.fromEntries(keys.map((k) => [k, stored[k] as number[]]));
    if (missing.length || Object.keys(kept).length !== Object.keys(stored).length) writeVectorFile(cfg.embedModel, kept);
    this.cache = { mtime, model: cfg.embedModel, items, vectors: keys.map((k) => kept[k] as number[]) };
    return this.cache;
  }

  /** Embeds the examples ahead of the first question (startup). */
  async warm(cfg: ModelConfig): Promise<void> { try { await this.ensure(cfg); } catch { /* best effort */ } }

  /** The k most similar examples to the question, with their similarity. */
  async similarScored(cfg: ModelConfig, question: string, k = 4): Promise<ScoredExample[]> {
    return timed('exampleSimilarity', async () => {
      try {
        const [c, q] = await Promise.all([this.ensure(cfg), embedQuery(cfg, question)]);
        if (!c.items.length) return [];
        return c.items.map((e, i) => ({ ...e, score: dot(c.vectors[i] ?? [], q) })).sort((a, b) => b.score - a.score).slice(0, k);
      } catch { return []; }
    });
  }

  /** The k most similar examples to the question. */
  async similar(cfg: ModelConfig, question: string, k = 4): Promise<Example[]> {
    return (await this.similarScored(cfg, question, k)).map(({ q, plan }) => ({ q, plan }));
  }

  /** Adds (or replaces, by question) verified examples. */
  add(examples: Example[]): number {
    const current = JSON.parse(readFileSync(EXAMPLES_PATH, 'utf8')) as Example[];
    const byQ = new Map(current.map((e) => [e.q.trim().toLowerCase(), e]));
    let added = 0;
    for (const e of examples) { if (!byQ.has(e.q.trim().toLowerCase())) added++; byQ.set(e.q.trim().toLowerCase(), e); }
    writeFileSync(EXAMPLES_PATH, `[\n${[...byQ.values()].map((e) => `  ${JSON.stringify(e)}`).join(',\n')}\n]\n`, 'utf8');
    return added;
  }
}

function dot(a: readonly number[], b: readonly number[]): number {
  let s = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) s += (a[i] as number) * (b[i] as number);
  return s;
}
