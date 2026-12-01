import { ChatOllama, OllamaEmbeddings } from '@langchain/ollama';
import type { ModelConfig } from '../config/schema.js';

/** Chat model built from the *current* config (called per question => parameters are always live). */
export function makeChat(cfg: ModelConfig, overrides: { temperature?: number; numPredict?: number; format?: Record<string, unknown> | 'json' } = {}): ChatOllama {
  return new ChatOllama({
    // Structured output: Ollama constrains generation to this JSON schema, so the reply is always parseable.
    ...(overrides.format ? { format: overrides.format } : {}),
    baseUrl: cfg.baseUrl,
    model: cfg.chatModel,
    temperature: overrides.temperature ?? cfg.temperature,
    topP: cfg.topP,
    topK: cfg.topK,
    numCtx: cfg.numCtx,
    numPredict: overrides.numPredict ?? cfg.numPredict,
    repeatPenalty: cfg.repeatPenalty,
    keepAlive: cfg.keepAlive,
    ...(cfg.seed !== undefined ? { seed: cfg.seed } : {}),
  });
}

export function makeEmbeddings(cfg: ModelConfig): OllamaEmbeddings {
  return new OllamaEmbeddings({ baseUrl: cfg.baseUrl, model: cfg.embedModel, keepAlive: cfg.keepAlive });
}

const isNomic = (cfg: ModelConfig): boolean => cfg.embedModel.toLowerCase().includes('nomic');
const MAX_EMBED_CHARS = 4000;

function l2(v: number[]): number[] {
  let s = 0;
  for (const x of v) s += x * x;
  const n = Math.sqrt(s) || 1;
  return v.map((x) => x / n);
}

export async function embedDocuments(cfg: ModelConfig, texts: string[]): Promise<number[][]> {
  const prefix = isNomic(cfg) ? 'search_document: ' : '';
  const vecs = await makeEmbeddings(cfg).embedDocuments(texts.map((t) => prefix + t.slice(0, MAX_EMBED_CHARS)));
  return vecs.map(l2);
}

export async function embedQuery(cfg: ModelConfig, text: string): Promise<number[]> {
  const prefix = isNomic(cfg) ? 'search_query: ' : '';
  return l2(await makeEmbeddings(cfg).embedQuery(prefix + text));
}

/** Loads the chat model into memory so the first real question doesn't pay the cold-start cost. */
export async function warmUp(cfg: ModelConfig): Promise<void> {
  try {
    await makeChat(cfg, { numPredict: 1, temperature: 0 }).invoke('hi');
  } catch {
    /* best effort */
  }
}

/** Friendly pre-flight: is Ollama up and are both models pulled? Returns a list of problems (empty = OK). */
export async function checkOllama(cfg: ModelConfig): Promise<string[]> {
  try {
    const res = await fetch(`${cfg.baseUrl}/api/tags`);
    if (!res.ok) return [`Ollama at ${cfg.baseUrl} answered HTTP ${res.status}`];
    const body = (await res.json()) as { models?: { name: string }[] };
    const names = (body.models ?? []).map((m) => m.name);
    const has = (m: string): boolean => names.some((n) => n === m || n === `${m}:latest` || n.startsWith(`${m}:`) && !m.includes(':'));
    const problems: string[] = [];
    if (!has(cfg.chatModel)) problems.push(`Chat model "${cfg.chatModel}" not found. Run: ollama pull ${cfg.chatModel}`);
    if (!has(cfg.embedModel)) problems.push(`Embedding model "${cfg.embedModel}" not found. Run: ollama pull ${cfg.embedModel}`);
    return problems;
  } catch {
    return [`Cannot reach Ollama at ${cfg.baseUrl}. Install it from https://ollama.com/download and make sure it is running (ollama serve).`];
  }
}
