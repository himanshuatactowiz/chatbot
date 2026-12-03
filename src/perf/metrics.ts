/**
 * Per-question performance metrics. One `Metrics` object is bound to the async context of a question
 * (AsyncLocalStorage), so any module (LLM wrapper, embeddings, Mongo command monitor, graph nodes) can record
 * timings and counters without threading an argument through every call.
 *
 * Everything here is best effort: when no question is active (startup, index sync, tests calling modules
 * directly) the recorders do nothing.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export type Stage =
  | 'rewrite' | 'extraction' | 'exampleSimilarity' | 'embedding' | 'understand' | 'verification'
  | 'mongoQuery' | 'retrieval' | 'answer';

export interface LlmCallInfo {
  stage: Stage;
  model: string;
  ms: number;
  promptTokens?: number;
  outputTokens?: number;
  /** Generation speed reported by Ollama (eval_count / eval_duration). */
  tokensPerSecond?: number;
  /** Prompt-processing speed (prompt_eval_count / prompt_eval_duration). Low prompt token counts on repeated prefixes mean the KV cache was reused. */
  promptTokensPerSecond?: number;
  /** Time Ollama spent loading the model (non-zero = the model was (re)loaded for this call). */
  loadMs?: number;
  /** The reply stopped at its token cap (done_reason "length"), not because it was finished. */
  truncated?: boolean;
}

export interface PerfReport {
  totalMs: number;
  stages: Partial<Record<Stage, number>>;
  model: string;
  llmCalls: number;
  embeddingCalls: number;
  embeddingCacheHits: number;
  dbCalls: number;
  promptTokens: number;
  outputTokens: number;
  /** Output tokens / generation time over all LLM calls of the question. */
  tokensPerSecond?: number;
  /** Replies cut off by their token cap. */
  truncatedCalls: number;
  /** Things worth seeing in the log, e.g. "prompt trimmed: examples 5 → 3". */
  notes: string[];
  llm: LlmCallInfo[];
}

export class Metrics {
  private readonly started = performance.now();
  readonly stages: Partial<Record<Stage, number>> = {};
  readonly llm: LlmCallInfo[] = [];
  embeddingCalls = 0;
  embeddingCacheHits = 0;
  dbCalls = 0;
  readonly notes: string[] = [];
  private genMs = 0;

  constructor(readonly model: string) {}

  add(stage: Stage, ms: number): void { this.stages[stage] = (this.stages[stage] ?? 0) + ms; }

  addLlm(info: LlmCallInfo, evalMs?: number): void {
    this.llm.push(info);
    if (evalMs) this.genMs += evalMs;
  }

  report(): PerfReport {
    const r1 = (n: number): number => Math.round(n);
    const promptTokens = this.llm.reduce((a, c) => a + (c.promptTokens ?? 0), 0);
    const outputTokens = this.llm.reduce((a, c) => a + (c.outputTokens ?? 0), 0);
    const stages = Object.fromEntries(Object.entries(this.stages).map(([k, v]) => [k, r1(v)])) as PerfReport['stages'];
    return {
      totalMs: r1(performance.now() - this.started),
      stages,
      model: this.model,
      llmCalls: this.llm.length,
      embeddingCalls: this.embeddingCalls,
      embeddingCacheHits: this.embeddingCacheHits,
      dbCalls: this.dbCalls,
      promptTokens,
      outputTokens,
      truncatedCalls: this.llm.filter((c) => c.truncated).length,
      notes: [...this.notes],
      ...(this.genMs > 0 ? { tokensPerSecond: Math.round((outputTokens / (this.genMs / 1000)) * 10) / 10 } : {}),
      llm: this.llm.map((c) => ({ ...c, ms: r1(c.ms) })),
    };
  }
}

const als = new AsyncLocalStorage<Metrics>();

export const currentMetrics = (): Metrics | undefined => als.getStore();
export const withMetrics = <T>(m: Metrics, fn: () => Promise<T>): Promise<T> => als.run(m, fn);

/** Times `fn` and adds the duration to `stage` of the current question (no-op outside a question). */
export async function timed<T>(stage: Stage, fn: () => Promise<T>): Promise<T> {
  const m = als.getStore();
  if (!m) return fn();
  const t = performance.now();
  try { return await fn(); } finally { m.add(stage, performance.now() - t); }
}

/** One-line summary for the CLI / web UI, e.g. "1 LLM call · understand 2.1s · mongo 0.04s · 1.2k→48 tok · 21 tok/s · 3 DB". */
export function perfSummary(p: PerfReport): string {
  const s = (ms: number | undefined): string => `${((ms ?? 0) / 1000).toFixed(ms !== undefined && ms < 100 ? 2 : 1)}s`;
  const k = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const parts = [`${p.llmCalls} LLM call${p.llmCalls === 1 ? '' : 's'}`];
  for (const st of ['rewrite', 'understand', 'mongoQuery', 'retrieval', 'answer'] as const) {
    if (p.stages[st] !== undefined) parts.push(`${st === 'mongoQuery' ? 'mongo' : st} ${s(p.stages[st])}`);
  }
  if (p.promptTokens || p.outputTokens) parts.push(`${k(p.promptTokens)}→${k(p.outputTokens)} tok`);
  if (p.tokensPerSecond) parts.push(`${p.tokensPerSecond} tok/s`);
  if (p.truncatedCalls) parts.push(`${p.truncatedCalls} reply cut off at the token cap`);
  if (p.notes?.length) parts.push(...p.notes);
  parts.push(`${p.embeddingCalls} embed${p.embeddingCacheHits ? ` (+${p.embeddingCacheHits} cached)` : ''}`, `${p.dbCalls} DB`);
  return parts.join(' · ');
}

/** A note for the current question's PERF line / chat log (no-op outside a question). */
export function perfNote(note: string): void { als.getStore()?.notes.push(note); }

/** Counters used by the Mongo command monitor and the embedding cache. */
export function countDbCall(): void { const m = als.getStore(); if (m) m.dbCalls++; }
export function countEmbedding(cacheHit: boolean): void {
  const m = als.getStore();
  if (!m) return;
  if (cacheHit) m.embeddingCacheHits++; else m.embeddingCalls++;
}

/** Reads Ollama's timing/token fields from a LangChain message's response_metadata. */
export function recordLlm(stage: Stage, model: string, ms: number, meta: Record<string, unknown> | undefined): void {
  const m = als.getStore();
  if (!m) return;
  m.add(stage, ms); // rewrite / understand / answer stage time = time spent in the model for that step
  const n = (k: string): number | undefined => (typeof meta?.[k] === 'number' ? (meta[k] as number) : undefined);
  const promptTokens = n('prompt_eval_count');
  const outputTokens = n('eval_count');
  const evalNs = n('eval_duration');
  const promptNs = n('prompt_eval_duration');
  const loadNs = n('load_duration');
  const truncated = meta?.['done_reason'] === 'length';
  const rate = (count: number | undefined, ns: number | undefined): number | undefined =>
    count !== undefined && ns ? Math.round((count / (ns / 1e9)) * 10) / 10 : undefined;
  const tps = rate(outputTokens, evalNs);
  const pps = rate(promptTokens, promptNs);
  m.addLlm({
    stage, model, ms,
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(tps !== undefined ? { tokensPerSecond: tps } : {}),
    ...(pps !== undefined ? { promptTokensPerSecond: pps } : {}),
    ...(loadNs !== undefined ? { loadMs: Math.round(loadNs / 1e6) } : {}),
    ...(truncated ? { truncated } : {}),
  }, evalNs ? evalNs / 1e6 : undefined);
}
