/**
 * Ollama over plain HTTP: /api/chat (structured JSON or streamed text) and /api/embed. Every call sends the same
 * num_ctx and keep_alive so the model stays loaded between questions.
 */
import type { Config } from './config.js';

export interface Message { role: 'system' | 'user' | 'assistant'; content: string }

interface ChatChunk {
  message?: { content?: string }; done?: boolean; done_reason?: string; error?: string;
  prompt_eval_count?: number; prompt_eval_duration?: number; eval_count?: number; eval_duration?: number; load_duration?: number;
}

/** Ollama's own timing of one model call (durations in ms), so latency is measured, not estimated. */
export interface CallTiming { stage: string; promptTokens: number; promptMs: number; outTokens: number; outMs: number; loadMs: number; wallMs: number }

const ms = (ns: number | undefined): number => Math.round((ns ?? 0) / 1e6);

/** Per-call overrides of the configured model settings. */
export interface CallOptions { model?: string; temperature?: number; think?: boolean; numPredict?: number; seed?: number }

function body(cfg: Config, messages: Message[], extra: { format?: unknown; stream: boolean; numPredict: number } & CallOptions): string {
  return JSON.stringify({
    model: extra.model || cfg.chatModel,
    messages,
    stream: extra.stream,
    think: extra.think ?? cfg.think,
    keep_alive: cfg.keepAlive,
    ...(extra.format ? { format: extra.format } : {}),
    options: { temperature: extra.temperature ?? 0, num_ctx: cfg.numCtx, num_predict: extra.numPredict, ...(extra.seed !== undefined ? { seed: extra.seed } : {}) },
  });
}

async function post(cfg: Config, path: string, payload: string, signal?: AbortSignal): Promise<Response> {
  const res = await fetch(`${cfg.baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload, ...(signal ? { signal } : {}) });
  if (!res.ok) throw new Error(`Ollama ${path} answered HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res;
}

/** Receives the timing of each model call (optional; tests/forms.ts records them). */
export type OnCall = (t: CallTiming) => void;

/** One reply constrained to a JSON schema (Ollama structured output). Returns the parsed object. */
export async function chatJson(cfg: Config, messages: Message[], schema: unknown, signal?: AbortSignal, onCall?: OnCall, stage = 'form', call: CallOptions = {}): Promise<unknown> {
  const started = Date.now();
  const numPredict = call.numPredict ?? (call.think ? cfg.thinkMaxTokens : cfg.formMaxTokens);
  const res = await post(cfg, '/api/chat', body(cfg, messages, { format: schema, stream: false, ...call, numPredict }), signal);
  const out = (await res.json()) as ChatChunk;
  if (out.error) throw new Error(`Ollama: ${out.error}`);
  onCall?.({
    stage, promptTokens: out.prompt_eval_count ?? 0, promptMs: ms(out.prompt_eval_duration), outTokens: out.eval_count ?? 0,
    outMs: ms(out.eval_duration), loadMs: ms(out.load_duration), wallMs: Date.now() - started,
  });
  const text = out.message?.content ?? '';
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`The model's reply was not valid JSON${out.done_reason === 'length' ? ' (cut off: raise formMaxTokens)' : ''}: ${text.slice(0, 200)}`);
  }
}

/** Streamed free-text reply (document search answers). Tokens go to onToken; returns the full text. */
export async function chatStream(cfg: Config, messages: Message[], onToken: (t: string) => void, signal?: AbortSignal): Promise<string> {
  const res = await post(cfg, '/api/chat', body(cfg, messages, { stream: true, numPredict: cfg.answerMaxTokens }), signal);
  if (!res.body) throw new Error('Ollama sent no response body');
  const decoder = new TextDecoder();
  let buffer = '';
  let out = '';
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as ChatChunk;
      if (msg.error) throw new Error(`Ollama: ${msg.error}`);
      const t = msg.message?.content ?? '';
      if (t) { out += t; onToken(t); }
    }
  }
  return out;
}

const isNomic = (cfg: Config): boolean => cfg.embedModel.toLowerCase().includes('nomic');
const l2 = (v: number[]): number[] => { const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1; return v.map((x) => x / n); };

/** Embeds texts (L2-normalised, so cosine similarity is a dot product). */
export async function embed(cfg: Config, texts: string[], kind: 'document' | 'query'): Promise<number[][]> {
  if (!texts.length) return [];
  const prefix = isNomic(cfg) ? (kind === 'document' ? 'search_document: ' : 'search_query: ') : '';
  const payload = JSON.stringify({ model: cfg.embedModel, input: texts.map((t) => prefix + t.slice(0, 4000)), keep_alive: cfg.keepAlive });
  // Embedding is idempotent: one retry covers Ollama restarting its embedding runner under load.
  const res = await post(cfg, '/api/embed', payload).catch(() => post(cfg, '/api/embed', payload));
  const out = (await res.json()) as { embeddings?: number[][] };
  if (!out.embeddings || out.embeddings.length !== texts.length) throw new Error('Ollama returned the wrong number of embeddings');
  return out.embeddings.map(l2);
}

/** Is Ollama up and are both models pulled? Returns problems (empty = OK). */
export async function checkOllama(cfg: Config): Promise<string[]> {
  try {
    const res = await fetch(`${cfg.baseUrl}/api/tags`);
    if (!res.ok) return [`Ollama at ${cfg.baseUrl} answered HTTP ${res.status}`];
    const names = (((await res.json()) as { models?: { name: string }[] }).models ?? []).map((m) => m.name);
    const has = (m: string): boolean => names.some((n) => n === m || n === `${m}:latest`);
    const problems: string[] = [];
    if (!has(cfg.chatModel)) problems.push(`Chat model "${cfg.chatModel}" is not installed. Run: ollama pull ${cfg.chatModel}`);
    if (!has(cfg.embedModel)) problems.push(`Embedding model "${cfg.embedModel}" is not installed. Run: ollama pull ${cfg.embedModel}`);
    return problems;
  } catch {
    return [`Cannot reach Ollama at ${cfg.baseUrl}. Is it running (ollama serve)?`];
  }
}

/** The installed digest of the chat and embedding models (for report headers): which exact weights were measured. */
export async function modelInfo(cfg: Config): Promise<{ chatDigest: string; embedDigest: string }> {
  const res = await fetch(`${cfg.baseUrl}/api/tags`);
  if (!res.ok) throw new Error(`Ollama at ${cfg.baseUrl} answered HTTP ${res.status}`);
  const models = ((await res.json()) as { models?: { name: string; digest?: string }[] }).models ?? [];
  const digest = (m: string): string => models.find((x) => x.name === m || x.name === `${m}:latest`)?.digest ?? 'not installed';
  return { chatDigest: digest(cfg.chatModel), embedDigest: digest(cfg.embedModel) };
}

/** Loads both models into memory so the first question doesn't pay the cold start. */
export async function warmUp(cfg: Config): Promise<void> {
  await Promise.allSettled([
    post(cfg, '/api/chat', body(cfg, [{ role: 'user', content: 'hi' }], { stream: false, numPredict: 1 })),
    embed(cfg, ['warm up'], 'query'),
  ]);
}
