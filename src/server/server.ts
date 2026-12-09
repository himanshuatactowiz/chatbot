/**
 * HTTP server (node:http, no framework).
 *   GET  /                    the chat page (public/)
 *   POST /api/chat            {sessionId, message} -> Server-Sent Events: status, token, answer, done | error
 *   GET  /api/health          Ollama status, model, and which database is read (host, name, record counts)
 *   GET  /api/capabilities    every metric the bot can answer
 *   POST /api/session/clear   {sessionId}
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { ask, type AskResult, capabilities, type Context, type Previous } from '../ask.js';
import { loadConfig, showDebug } from '../config.js';
import { dbInfo } from '../db.js';
import { checkOllama } from '../llm.js';
import { compactForm } from '../understand/form.js';

const PUBLIC_DIR = resolve(process.cwd(), 'public');
const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};
const MAX_BODY = 32 * 1024;
const ChatBody = z.object({ sessionId: z.string().min(8).max(64), message: z.string().trim().min(1).max(1500) });

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request too large');
    chunks.push(c as Buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'Invalid JSON'); }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function friendly(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/ECONNREFUSED|fetch failed/i.test(m)) return 'Cannot reach Ollama. Is it running?';
  return m.length > 300 ? `${m.slice(0, 300)}…` : m;
}

export function startServer(ctx: Context, host: string, port: number): Promise<Server> {
  const sessions = new Sessions();
  const queue = new Queue();
  const chatLog = new ChatLog();

  async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = ChatBody.safeParse(await readJson(req));
    if (!parsed.success) throw new HttpError(400, 'Message must be 1-1500 characters.');
    const { sessionId, message } = parsed.data;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (event: string, data: unknown): void => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
    const abort = new AbortController();
    res.on('close', () => { if (!res.writableEnded) abort.abort(); });
    if (queue.length > 0) send('status', { text: `waiting for ${queue.length} other question${queue.length > 1 ? 's' : ''}…` });

    let result: AskResult | undefined;
    let failure: unknown;
    try {
      await queue.run(async () => {
        if (abort.signal.aborted) return;
        result = await ask(ctx, message, {
          previous: sessions.previous(sessionId),
          onStatus: (text) => send('status', { text }),
          onToken: (text) => send('token', { text }),
          signal: abort.signal,
        });
        // Only an answered question becomes the base for follow-ups (a clarifying question keeps the earlier one).
        if (result.form && (result.answer.kind === 'metric' || result.answer.kind === 'record')) sessions.set(sessionId, { question: message, form: result.form });
        const { text: _text, ...answer } = result.answer;
        send('answer', { ...answer, ...(showDebug() ? { debug: { form: result.form ? compactForm(result.form) : undefined, problems: result.problems, pipelines: result.pipelines } } : {}) });
        send('done', { seconds: Math.round(result.seconds * 10) / 10 });
      });
    } catch (e) {
      failure = e;
      if (!abort.signal.aborted) send('error', { message: friendly(e) });
    } finally {
      res.end();
      chatLog.write(sessionId, message, loadConfig().chatModel, result, failure);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const method = req.method ?? 'GET';
    const s = STATIC[path];
    if (method === 'GET' && s) {
      const body = await readFile(resolve(PUBLIC_DIR, s.file)).catch(() => undefined);
      if (!body) throw new HttpError(404, `${s.file} not found`);
      res.writeHead(200, { 'Content-Type': s.type, 'Cache-Control': 'no-cache' });
      res.end(body);
      return;
    }
    if (method === 'GET' && path === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (method === 'GET' && path === '/api/health') {
      const cfg = loadConfig();
      const problems = await checkOllama(cfg);
      return sendJson(res, 200, { ok: problems.length === 0, problems, chatModel: cfg.chatModel, database: await dbInfo(ctx.db), indexedRecords: ctx.docs().length, queued: queue.length });
    }
    if (method === 'GET' && path === '/api/capabilities') return sendJson(res, 200, { metrics: capabilities() });
    if (method === 'POST' && path === '/api/session/clear') {
      const id = z.object({ sessionId: z.string() }).safeParse(await readJson(req));
      if (id.success) { sessions.clear(id.data.sessionId); chatLog.end(id.data.sessionId); }
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && path === '/api/chat') return chat(req, res);
    throw new HttpError(404, 'Not found');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (!res.headersSent) sendJson(res, e instanceof HttpError ? e.status : 500, { error: e instanceof Error ? e.message : 'Server error' });
      else res.end();
    });
  });
  return new Promise((ok, fail) => {
    server.once('error', (e: NodeJS.ErrnoException) => fail(e.code === 'EADDRINUSE' ? new Error(`Port ${port} is already in use. Set another with PORT=<number> in .env.`) : e));
    server.listen(port, host, () => ok(server));
  });
}

export function lanAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((l) => l ?? []).filter((i) => i.family === 'IPv4' && !i.internal).map((i) => i.address);
}

// ============ Chat sessions and the one-at-a-time queue ==========================================
/**
 * In-memory chat sessions: each keeps the last question and its form, so a follow-up ("and for Ajay?") starts from
 * it. Nothing is written to disk; a restart clears everything.
 */
const TTL_MS = 2 * 60 * 60 * 1000;

export class Sessions {
  private readonly map = new Map<string, { previous?: Previous; at: number }>();

  constructor() { setInterval(() => this.sweep(), 10 * 60 * 1000).unref(); }

  previous(id: string): Previous | undefined { return this.map.get(id)?.previous; }

  set(id: string, previous: Previous | undefined): void { this.map.set(id, { ...(previous ? { previous } : {}), at: Date.now() }); }

  clear(id: string): void { this.map.delete(id); }

  private sweep(): void {
    const cutoff = Date.now() - TTL_MS;
    for (const [id, s] of this.map) if (s.at < cutoff) this.map.delete(id);
  }
}

/** Runs questions one at a time (a local model serves one question at a time). */
export class Queue {
  private tail: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  get length(): number { return this.waiting; }

  run<T>(job: () => Promise<T>): Promise<T> {
    this.waiting++;
    const result = this.tail.then(job, job);
    this.tail = result.then(() => undefined, () => undefined).finally(() => { this.waiting--; });
    return result;
  }
}

// ============ Chat log files =====================================================================
/**
 * One readable file per chat: logs/chats/<date>/<time>_<id>.log. Each question is written with the form the model
 * filled (and what it read in the question first), any problems found in it, the MongoDB pipelines that ran and the answer, so a wrong reply can be traced to
 * the step that went wrong (understanding vs metric). CHAT_LOG=false turns it off; CHAT_LOG_DIR moves it.
 */
const enabled = (): boolean => !/^(0|false|off|no)$/i.test(process.env['CHAT_LOG'] ?? 'true');
const dir = (): string => resolve(process.cwd(), process.env['CHAT_LOG_DIR'] ?? join('logs', 'chats'));
const pad = (n: number): string => String(n).padStart(2, '0');
const stamp = (d = new Date()): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const indent = (s: string): string => s.split('\n').map((l) => `    ${l}`).join('\n');

export class ChatLog {
  private readonly files = new Map<string, string>();

  private file(chatId: string, source: string): string {
    let f = this.files.get(chatId);
    if (f) return f;
    const now = new Date();
    const day = join(dir(), `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
    mkdirSync(day, { recursive: true });
    f = join(day, `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}_${chatId.slice(0, 8)}.log`);
    appendFileSync(f, `NEW CHAT  ${stamp(now)}  id=${chatId}  source=${source}\n${'='.repeat(78)}\n`, 'utf8');
    this.files.set(chatId, f);
    return f;
  }

  end(chatId: string): void { this.files.delete(chatId); }

  write(chatId: string, question: string, model: string, result: AskResult | undefined, error: unknown, source = 'web'): void {
    if (!enabled()) return;
    try {
      const L = [`\n[${stamp()}] ${error ? 'ERROR' : result?.answer.kind ?? '?'}  ${result ? `${result.seconds.toFixed(1)}s  model calls=${result.attempts}` : ''}  model=${model}`, `USER: ${question}`];
      if (result?.reading) L.push(`READING: ${JSON.stringify(result.reading)}`);
      if (result?.form) L.push(`FORM: ${JSON.stringify(compactForm(result.form))}`);
      if (result?.fixes.length) L.push('FORM CLEAN-UPS:', ...result.fixes.map((x) => `  - ${x}`));
      if (result?.problems.length) L.push('FORM PROBLEMS:', ...result.problems.map((p) => `  - ${p}`));
      result?.pipelines.forEach((p, i) => L.push(`PIPELINE ${i + 1}:`, indent(JSON.stringify(p))));
      if (result) L.push('ANSWER:', indent(result.answer.text));
      if (error) L.push(`ERROR: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      appendFileSync(this.file(chatId, source), `${L.join('\n')}\n${'-'.repeat(78)}\n`, 'utf8');
    } catch (e) {
      console.error('chat log write failed:', e instanceof Error ? e.message : e);
    }
  }
}
