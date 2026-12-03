import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { ChatOllama, OllamaEmbeddings } from '@langchain/ollama';
import type { ModelConfig } from '../config/schema.js';
import { countEmbedding, currentMetrics, recordLlm, type Stage } from '../perf/metrics.js';
import { observePrompt } from './budget.js';

export interface ChatOverrides {
  temperature?: number;
  numPredict?: number;
  repeatPenalty?: number;
  format?: Record<string, unknown> | 'json';
  /** Streaming only: if the reply stops at its token cap, ask the model to go on, at most this many times. */
  continuations?: number;
}

/** A chat reply and whether it stopped at its token cap (done_reason "length") instead of finishing. */
export interface ChatResult { text: string; truncated: boolean; outputTokens?: number }

const promptChars = (messages: BaseMessage[]): number => messages.reduce((n, m) => n + textOf(m.content).length, 0);
const metaNum = (meta: Record<string, unknown> | undefined, k: string): number | undefined => (typeof meta?.[k] === 'number' ? meta[k] as number : undefined);
/** Sent after a cut-off reply (what hosted APIs do on stop_reason "max_tokens": hand the text back and continue). */
export const CONTINUE_PROMPT = 'Your reply was cut off. Continue exactly where it stopped: do not repeat anything and do not start over.';

/**
 * Every call uses the same num_ctx and keep_alive, so Ollama never reloads the model between steps of a question
 * (a different num_ctx forces a reload). Sampling options (temperature, num_predict, …) are per request and don't.
 */
function chatOptions(cfg: ModelConfig, o: ChatOverrides, withThink: boolean): ConstructorParameters<typeof ChatOllama>[0] {
  return {
    // Structured output: Ollama constrains generation to this JSON schema, so the reply is always parseable.
    ...(o.format ? { format: o.format } : {}),
    baseUrl: cfg.baseUrl,
    model: cfg.chatModel,
    temperature: o.temperature ?? cfg.temperature,
    topP: cfg.topP,
    topK: cfg.topK,
    numCtx: cfg.numCtx,
    numPredict: o.numPredict ?? cfg.numPredict,
    repeatPenalty: o.repeatPenalty ?? cfg.repeatPenalty,
    keepAlive: cfg.keepAlive,
    ...(cfg.seed !== undefined ? { seed: cfg.seed } : {}),
    ...(withThink && cfg.think !== undefined ? { think: cfg.think } : {}),
  };
}

/** Models that rejected the `think` flag: it is not sent to them again (no error on every question). */
const noThink = new Set<string>();
const sendThink = (cfg: ModelConfig): boolean => cfg.think !== undefined && !noThink.has(cfg.chatModel);
const isThinkError = (e: unknown): boolean => e instanceof Error && /think/i.test(e.message);

/** Clients are cached per option set: the config is still read per question, but unchanged settings reuse the client. */
const chatCache = new Map<string, ChatOllama>();
export function makeChat(cfg: ModelConfig, overrides: ChatOverrides = {}): ChatOllama {
  const opts = chatOptions(cfg, overrides, sendThink(cfg));
  const key = JSON.stringify(opts);
  let c = chatCache.get(key);
  if (!c) {
    if (chatCache.size > 32) chatCache.clear();
    c = new ChatOllama(opts);
    chatCache.set(key, c);
  }
  return c;
}

const textOf = (content: unknown): string =>
  typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((p) => (typeof p === 'object' && p !== null && 'text' in p && typeof p.text === 'string' ? p.text : '')).join('') : '';

/** One non-streaming chat call, timed and recorded under `stage` (tokens, tokens/s, load time). */
export async function chatInvoke(stage: Stage, cfg: ModelConfig, messages: BaseMessage[], overrides: ChatOverrides = {}, signal?: AbortSignal): Promise<string> {
  return (await chatCall(stage, cfg, messages, overrides, signal)).text;
}

/** Like chatInvoke, and says whether the reply was cut off by its token cap. */
export async function chatCall(stage: Stage, cfg: ModelConfig, messages: BaseMessage[], overrides: ChatOverrides = {}, signal?: AbortSignal): Promise<ChatResult> {
  const t = performance.now();
  let res;
  try {
    res = await makeChat(cfg, overrides).invoke(messages, signal ? { signal } : {});
  } catch (e) {
    if (!sendThink(cfg) || !isThinkError(e)) throw e;
    noThink.add(cfg.chatModel);
    return chatCall(stage, cfg, messages, overrides, signal);
  }
  recordLlm(stage, cfg.chatModel, performance.now() - t, res.response_metadata);
  observePrompt(promptChars(messages), metaNum(res.response_metadata, 'prompt_eval_count'));
  const truncated = res.response_metadata?.['done_reason'] === 'length';
  const outputTokens = metaNum(res.response_metadata, 'eval_count');
  const content = textOf(res.content);
  const reasoning = res.additional_kwargs?.['reasoning_content'];
  if (content.trim() === '' && typeof reasoning === 'string' && reasoning.trim() !== '') {
    // A thinking model (Gemma 4, Qwen 3…) spent the whole num_predict budget on hidden reasoning, so the reply is
    // empty. Ask again once with thinking explicitly off instead of failing (the planner's JSON never arrived).
    if (cfg.think !== false && !noThink.has(cfg.chatModel)) {
      return chatCall(stage, { ...cfg, think: false }, messages, overrides, signal);
    }
    throw new EmptyReplyError(`The model wrote ${String(res.response_metadata?.['eval_count'] ?? 'its')} tokens of hidden reasoning and no answer (done_reason: ${String(res.response_metadata?.['done_reason'] ?? '?')}). It ignores think=false; use a non-thinking model variant or raise numPredict.`);
  }
  return { text: content, truncated, ...(outputTokens !== undefined ? { outputTokens } : {}) };
}

/** The model produced only hidden reasoning, no reply text. */
export class EmptyReplyError extends Error {}

/**
 * Streaming chat call: tokens go to `onToken` as they arrive; returns the full text. With `continuations`, a reply
 * cut off at its token cap is continued: the text so far goes back as the model's own message and it is asked to
 * go on (new tokens keep streaming to `onToken`).
 */
export async function chatStream(
  stage: Stage, cfg: ModelConfig, messages: BaseMessage[], overrides: ChatOverrides = {},
  onToken?: (t: string) => void, signal?: AbortSignal,
): Promise<string> {
  let out = '';
  let convo = messages;
  for (let round = 0; ; round++) {
    const t = performance.now();
    let part = '';
    let meta: Record<string, unknown> | undefined;
    try {
      const stream = await makeChat(cfg, overrides).stream(convo, signal ? { signal } : {});
      for await (const chunk of stream) {
        const s = textOf(chunk.content);
        if (s) { part += s; onToken?.(s); }
        if (chunk.response_metadata && ('eval_count' in chunk.response_metadata || 'done_reason' in chunk.response_metadata)) meta = { ...meta, ...chunk.response_metadata };
      }
    } catch (e) {
      if (out === '' && part === '' && sendThink(cfg) && isThinkError(e)) { noThink.add(cfg.chatModel); return chatStream(stage, cfg, messages, overrides, onToken, signal); }
      throw e;
    }
    recordLlm(stage, cfg.chatModel, performance.now() - t, meta);
    observePrompt(promptChars(convo), metaNum(meta, 'prompt_eval_count'));
    out += part;
    const cutOff = meta?.['done_reason'] === 'length';
    if (!cutOff || round >= (overrides.continuations ?? 0) || part.trim() === '' || signal?.aborted) return out;
    convo = [...messages, new AIMessage(out), new HumanMessage(CONTINUE_PROMPT)];
  }
}

// ------------------------------------------------------------------ embeddings

const embedCache = new Map<string, OllamaEmbeddings>();
export function makeEmbeddings(cfg: ModelConfig): OllamaEmbeddings {
  const key = `${cfg.baseUrl}|${cfg.embedModel}|${cfg.keepAlive}`;
  let e = embedCache.get(key);
  if (!e) { e = new OllamaEmbeddings({ baseUrl: cfg.baseUrl, model: cfg.embedModel, keepAlive: cfg.keepAlive }); embedCache.set(key, e); }
  return e;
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
  if (!texts.length) return [];
  const prefix = isNomic(cfg) ? 'search_document: ' : '';
  const t = performance.now();
  const vecs = await makeEmbeddings(cfg).embedDocuments(texts.map((x) => prefix + x.slice(0, MAX_EMBED_CHARS)));
  countEmbedding(false);
  currentMetrics()?.add('embedding', performance.now() - t);
  return vecs.map(l2);
}

/**
 * Query embeddings are cached (LRU, keyed by model + text) and concurrent requests for the same text share one
 * call. One question is embedded several times otherwise: example similarity, every self-correction round,
 * vector retrieval, and value/field matching all embed the same strings.
 */
const QUERY_CACHE_MAX = 1000;
const queryCache = new Map<string, Promise<number[]>>();

export async function embedQuery(cfg: ModelConfig, text: string): Promise<number[]> {
  const prefix = isNomic(cfg) ? 'search_query: ' : '';
  const key = `${cfg.baseUrl}|${cfg.embedModel}|${prefix}${text}`;
  const hit = queryCache.get(key);
  if (hit) {
    countEmbedding(true);
    queryCache.delete(key); queryCache.set(key, hit); // refresh LRU position
    return hit;
  }
  const p = (async () => {
    const t = performance.now();
    const v = l2(await makeEmbeddings(cfg).embedQuery(prefix + text.slice(0, MAX_EMBED_CHARS)));
    currentMetrics()?.add('embedding', performance.now() - t);
    return v;
  })();
  countEmbedding(false);
  queryCache.set(key, p);
  p.catch(() => queryCache.delete(key)); // never cache a failure
  if (queryCache.size > QUERY_CACHE_MAX) queryCache.delete(queryCache.keys().next().value as string);
  return p;
}

/** Loads the chat and embedding models into memory (in parallel) so the first question doesn't pay the cold start. */
export async function warmUp(cfg: ModelConfig): Promise<void> {
  await Promise.allSettled([
    // Same num_ctx as real questions, so this load is the one they reuse.
    chatInvoke('answer', cfg, [new HumanMessage('hi')], { numPredict: 1, temperature: 0 }),
    makeEmbeddings(cfg).embedQuery('warm up'),
  ]);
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
