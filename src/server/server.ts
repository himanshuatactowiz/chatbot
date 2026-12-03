/**
 * HTTP server (node:http, no framework).
 *   GET  /                    the chat page (public/)
 *   POST /api/chat            {sessionId, message} -> Server-Sent Events: status, token, answer, done | error
 *   GET  /api/health          Ollama status, model, and which database is read (host, name, record counts)
 *   GET  /api/capabilities    every metric the bot can answer
 *   POST /api/session/clear   {sessionId}
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { z } from 'zod';
import { ask, capabilities, type AskResult, type Context } from '../ask.js';
import { loadConfig, showDebug } from '../config.js';
import { dbInfo } from '../db.js';
import { checkOllama } from '../llm.js';
import { compactForm } from '../understand/form.js';
import { ChatLog } from './chatlog.js';
import { Queue, Sessions } from './sessions.js';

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
