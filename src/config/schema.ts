import { z } from 'zod';

export const ModelConfigSchema = z.object({
  baseUrl: z.string().url().default('http://localhost:11434'),
  chatModel: z.string().min(1).default('qwen2.5:7b-instruct'),
  embedModel: z.string().min(1).default('nomic-embed-text'),
  temperature: z.number().min(0).max(2).default(0.2),
  topP: z.number().min(0).max(1).default(0.9),
  topK: z.number().int().min(1).max(500).default(40),
  numCtx: z.number().int().min(512).max(131072).default(8192),
  numPredict: z.number().int().min(-1).max(32768).default(768),
  repeatPenalty: z.number().min(0.5).max(2).default(1.1),
  seed: z.number().int().optional(),
  keepAlive: z.string().default('30m'),
  routerMode: z.enum(['auto', 'rag', 'tools']).default('auto'),
  /** template = format exact tool results directly (fast, no 2nd model call); llm = let the model phrase them. */
  answerMode: z.enum(['template', 'llm']).default('template'),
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
