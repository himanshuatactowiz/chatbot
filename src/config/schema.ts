import { z } from 'zod';

export const ModelConfigSchema = z.object({
  baseUrl: z.string().url().default('http://localhost:11434'),
  chatModel: z.string().min(1).default('gemma4:31b'),
  embedModel: z.string().min(1).default('nomic-embed-text'),
  temperature: z.number().min(0).max(2).default(0.2),
  topP: z.number().min(0).max(1).default(0.9),
  topK: z.number().int().min(1).max(500).default(40),
  numCtx: z.number().int().min(512).max(131072).default(16384),
  numPredict: z.number().int().min(-1).max(32768).default(768),
  /** Longest plan the planner may write (JSON). A cut-off plan is retried once with double this. */
  plannerMaxTokens: z.number().int().min(256).max(16384).default(2048),
  /** Longest written summary (answerMode "llm" / comparisons); short summaries use at most 160. */
  summaryMaxTokens: z.number().int().min(64).max(8192).default(400),
  /** A free-text reply cut off by its token cap is continued up to this many times (0 = never). */
  maxContinuations: z.number().int().min(0).max(5).default(2),
  repeatPenalty: z.number().min(0.5).max(2).default(1.1),
  seed: z.number().int().optional(),
  keepAlive: z.string().default('24h'),
  /**
   * Thinking mode for models that support it (Gemma 4, Qwen 3…). Off by default: the planner is constrained to a
   * JSON schema and already gets the rules, values and verified examples, so hidden reasoning tokens mostly add
   * latency. Unset = don't send the flag (model default). If the model doesn't support it, the flag is dropped.
   */
  think: z.boolean().optional(),
  routerMode: z.enum(['auto', 'rag', 'tools']).default('auto'),
  /**
   * Data answers always show the exact results first. narrate = then a short model summary (tables / several
   * queries only; numbers not in the data are dropped); template = no summary (fastest); llm = a longer summary.
   */
  answerMode: z.enum(['narrate', 'template', 'llm']).default('narrate'),
  maxToolIterations: z.number().int().min(1).max(8).default(3),
  retrievalTopK: z.number().int().min(1).max(50).default(8),
  minScore: z.number().min(0).max(1).default(0.3),
  maxContextChars: z.number().int().min(1000).max(100000).default(9000),
  showSources: z.boolean().default(false),
  /** Append every question, tool call and answer to data/query-log.jsonl (source of new test cases). */
  logQueries: z.boolean().default(true),
  systemPrompt: z.string().optional(),
});

export type ModelConfig = z.infer<typeof ModelConfigSchema>;
export type ModelConfigKey = keyof ModelConfig;
