/**
 * Ollama over plain HTTP: /api/chat (structured JSON or streamed text) and /api/embed. Every call sends the same
 * num_ctx and keep_alive so the model stays loaded between questions.
 */
import type { Config } from './config.js';

export interface Message { role: 'system' | 'user' | 'assistant'; content: string }

interface ChatChunk { message?: { content?: string }; done?: boolean; done_reason?: string; error?: string }

function body(cfg: Config, messages: Message[], extra: { format?: unknown; stream: boolean; numPredict: number }): string {
  return JSON.stringify({
    model: cfg.chatModel,
    messages,
    stream: extra.stream,
    think: cfg.think,
    keep_alive: cfg.keepAlive,
    ...(extra.format ? { format: extra.format } : {}),
    options: { temperature: 0, num_ctx: cfg.numCtx, num_predict: extra.numPredict },
  });
}

async function post(cfg: Config, path: string, payload: string, signal?: AbortSignal): Promise<Response> {
  const res = await fetch(`${cfg.baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload, ...(signal ? { signal } : {}) });
  if (!res.ok) throw new Error(`Ollama ${path} answered HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res;
}

/** One reply constrained to a JSON schema (Ollama structured output). Returns the parsed object. */
export async function chatJson(cfg: Config, messages: Message[], schema: unknown, signal?: AbortSignal): Promise<unknown> {
  const res = await post(cfg, '/api/chat', body(cfg, messages, { format: schema, stream: false, numPredict: cfg.formMaxTokens }), signal);
  const out = (await res.json()) as ChatChunk;
  if (out.error) throw new Error(`Ollama: ${out.error}`);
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
  const res = await post(cfg, '/api/embed', JSON.stringify({ model: cfg.embedModel, input: texts.map((t) => prefix + t.slice(0, 4000)), keep_alive: cfg.keepAlive }));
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

/** Loads both models into memory so the first question doesn't pay the cold start. */
export async function warmUp(cfg: Config): Promise<void> {
  await Promise.allSettled([
    post(cfg, '/api/chat', body(cfg, [{ role: 'user', content: 'hi' }], { stream: false, numPredict: 1 })),
    embed(cfg, ['warm up'], 'query'),
  ]);
}
