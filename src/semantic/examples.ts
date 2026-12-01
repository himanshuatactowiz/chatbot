/**
 * Verified examples (question -> plan) in config/examples.json. The most similar ones are put in the prompt
 * (dynamic few-shot), so the model copies a proven pattern instead of guessing. Reviewers add examples by marking
 * question-bank rows as correct (tests/promote-examples.ts): the bot improves without code changes.
 */
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ModelConfig } from '../config/schema.js';
import { embedDocuments, embedQuery } from '../llm/ollama.js';
import { PlanSchema, type Plan } from './spec.js';

export const EXAMPLES_PATH = resolve(process.cwd(), 'config', 'examples.json');

export interface Example { q: string; plan: Plan }

export class ExampleStore {
  private cache: { mtime: number; model: string; items: Example[]; vectors: number[][] } | undefined;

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
    if (!this.cache || this.cache.mtime !== mtime || this.cache.model !== cfg.embedModel) {
      const items = this.load();
      this.cache = { mtime, model: cfg.embedModel, items, vectors: items.length ? await embedDocuments(cfg, items.map((e) => e.q)) : [] };
    }
    return this.cache;
  }

  /** The k most similar examples to the question. */
  async similar(cfg: ModelConfig, question: string, k = 4): Promise<Example[]> {
    try {
      const c = await this.ensure(cfg);
      if (!c.items.length) return [];
      const q = await embedQuery(cfg, question);
      return c.items.map((e, i) => ({ e, s: dot(c.vectors[i] ?? [], q) })).sort((a, b) => b.s - a.s).slice(0, k).map((x) => x.e);
    } catch { return []; }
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
