/**
 * Model settings: config/model.json, re-read on every question so edits apply without a restart.
 * The file is required: without it the model silently fell back to defaults, so test reports could not say which
 * model they measured. Env vars OLLAMA_BASE_URL / CHAT_MODEL / EMBED_MODEL are lower-priority defaults (the file wins).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

export const ConfigSchema = z.object({
  baseUrl: z.string().url().default('http://localhost:11434'),
  chatModel: z.string().min(1).default('qwen3:8b'),
  embedModel: z.string().min(1).default('nomic-embed-text'),
  /** Same value on every call, so Ollama never reloads the model between questions. */
  numCtx: z.number().int().min(2048).max(131072).default(8192),
  keepAlive: z.string().default('24h'),
  /** Thinking mode for models that have it (Qwen 3…). Off: filling a form needs no hidden reasoning. */
  think: z.boolean().default(false),
  /** Longest form the model may write (JSON). */
  formMaxTokens: z.number().int().min(128).max(4096).default(400),
  /** Longest document-search answer. */
  answerMaxTokens: z.number().int().min(64).max(4096).default(400),
  /** Document search: records retrieved, minimum similarity, and characters of record text given to the model. */
  retrievalTopK: z.number().int().min(1).max(30).default(6),
  minScore: z.number().min(0).max(1).default(0.3),
  /**
   * Understanding: a condition whose closest catalog entry scores below this is not guessed at: the bot asks what it
   * means ("stuck", "critical"). Separate from minScore, which is for document search.
   */
  conditionMinScore: z.number().min(0).max(1).default(0.3),
  /**
   * Understanding: when two conditions chose two metrics, one may become a filter of the other only if that filter
   * scores at most this much below its metric (so "in R&D" can become "R&D work: yes", "QA Running" never "Assigned").
   */
  filterSwapMargin: z.number().min(0).max(1).default(0.12),
  /**
   * Understanding: a breakdown question whose reading names no field takes the field closest to a phrase of its
   * summary when that scores at least this; otherwise the bot asks what to break down by. 0 = off.
   */
  breakdownMinScore: z.number().min(0).max(1).default(0.6),
  /** Understanding: a metric this close to a condition's best candidate (cosine) is offered for it too. */
  coverMargin: z.number().min(0).max(1).default(0.05),
  /** Understanding: metrics whose unit is this far below the best match of what the question counts count other things. */
  unitMargin: z.number().min(0).max(1).default(0.1),
  maxContextChars: z.number().int().min(1000).max(50000).default(6000),
  /**
   * Understanding: weight of word overlap (BM25 over the same catalog text, scaled to 0..1 per query) added to the
   * embedding similarity of each candidate. 0 = embeddings only. Catches what the user names literally ("operations").
   */
  lexicalWeight: z.number().min(0).max(1).default(0.08),
  /** Understanding: solved questions shown to the model as examples (read and pick), most similar first. 0 = none. */
  examplesK: z.number().int().min(0).max(12).default(4),
  /** Understanding: an example is shown only when its question is at least this similar (cosine) to the user's. */
  exampleMinScore: z.number().min(0).max(1).default(0.62),
  /**
   * Understanding: how many times the model picks. 1 = once, at temperature 0. More: the extra picks are sampled at
   * sampleTemperature; when they disagree on the metric or filters the bot asks which was meant instead of guessing.
   */
  pickSamples: z.number().int().min(1).max(7).default(1),
  sampleTemperature: z.number().min(0).max(2).default(0.7),
  /** Understanding: "majority" answers when most picks agree; "unanimous" asks unless every pick agrees. */
  agreement: z.enum(['majority', 'unanimous']).default('majority'),
  /** Thinking for the pick step only (models that have it), with its own token budget. Off by default: it is slower. */
  pickThink: z.boolean().default(false),
  thinkMaxTokens: z.number().int().min(256).max(16384).default(3000),
  /** Optional different model for the read or the pick step (empty = chatModel). */
  readModel: z.string().default(''),
  pickModel: z.string().default(''),
});

export type Config = z.infer<typeof ConfigSchema>;

export const CONFIG_PATH = resolve(process.cwd(), 'config', 'model.json');

export function loadConfig(path = CONFIG_PATH): Config {
  if (!existsSync(path)) throw new Error(`Config file not found: ${resolve(path)}`);
  const env: Record<string, unknown> = {};
  if (process.env['OLLAMA_BASE_URL']) env['baseUrl'] = process.env['OLLAMA_BASE_URL'];
  if (process.env['CHAT_MODEL']) env['chatModel'] = process.env['CHAT_MODEL'];
  if (process.env['EMBED_MODEL']) env['embedModel'] = process.env['EMBED_MODEL'];
  const file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  return ConfigSchema.parse({ ...env, ...file });
}

/** SHOW_DEBUG=true in .env adds the filled form and the MongoDB pipelines to each answer. */
export const showDebug = (): boolean => /^(1|true|on|yes)$/i.test(process.env['SHOW_DEBUG'] ?? '');
