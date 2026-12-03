import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { z } from 'zod';
import { CONFIG_KEYS, loadConfig, resetConfig, setConfigValue } from '../config/loader.js';
import { perfSummary } from '../perf/metrics.js';
import { ask, type buildGraph } from '../graph/graph.js';
import { checkOllama } from '../llm/ollama.js';
import { Queue, Sessions } from './sessions.js';
import { ChatLog } from './chatlog.js';
import type { AskResult } from '../graph/graph.js';
import type { Envelope } from '../answer/envelope.js';
import { PromptTooLargeError } from '../llm/budget.js';

/**
 * SHOW_DEBUG=true in .env shows developer details in the web UI: the query used, interpretation and notes, sources,
 * model / timing line and the settings drawer. Off by default, so end users only see the answer.
 */
export const showDebug = (): boolean => /^(1|true|on|yes)$/i.test(process.env['SHOW_DEBUG'] ?? '');

const PUBLIC_DIR = resolve(process.cwd(), 'public');
const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};
const MAX_BODY = 32 * 1024;
const MAX_MESSAGE = 1500;

export interface ServerDeps {
  graph: ReturnType<typeof buildGraph>;
  indexInfo: () => { docs: number; builtAt: string };
  reindex: () => Promise<void>;
}

const ChatBody = z.object({ sessionId: z.string().min(8).max(64), message: z.string().trim().min(1).max(MAX_MESSAGE) });
const SetBody = z.object({ key: z.string(), value: z.string().max(4000) });
const ClientError = z.object({ sessionId: z.string().min(8).max(64), message: z.string().max(1000), stack: z.string().max(4000).optional(), question: z.string().max(MAX_MESSAGE).optional() });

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

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

export function startServer(deps: ServerDeps, host: string, port: number): Promise<Server> {
  const sessions = new Sessions();
  const queue = new Queue();
  const chatLog = new ChatLog();
  let reindexing = false;

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (!res.headersSent) sendJson(res, status, { error: e instanceof Error ? e.message : 'Server error' });
      else res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'GET' && STATIC[path]) {
      const s = STATIC[path];
      const body = await readFile(resolve(PUBLIC_DIR, s.file)).catch(() => undefined);
      if (!body) throw new HttpError(404, `${s.file} not found. Run "npm run build:web".`);
      res.writeHead(200, { 'Content-Type': s.type, 'Cache-Control': 'no-cache' });
      res.end(body);
      return;
    }

    if (method === 'GET' && path === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === 'GET' && path === '/api/health') {
      const cfg = loadConfig();
      const problems = await checkOllama(cfg);
      return sendJson(res, 200, { ok: problems.length === 0, problems, index: deps.indexInfo(), chatModel: cfg.chatModel, queued: queue.length, reindexing, debug: showDebug() });
    }
    // Settings and re-index are developer tools: only available with SHOW_DEBUG=true.
    if ((path === '/api/config' || path === '/api/reindex') && !showDebug()) throw new HttpError(403, 'Developer tools are off (set SHOW_DEBUG=true in .env).');
    if (method === 'GET' && path === '/api/config') return sendJson(res, 200, { config: loadConfig(), keys: CONFIG_KEYS });
    if (method === 'PUT' && path === '/api/config') {
      const body = SetBody.safeParse(await readJson(req));
      if (!body.success) throw new HttpError(400, 'Expected { key, value }');
      try { return sendJson(res, 200, { config: setConfigValue(body.data.key, body.data.value) }); }
      catch (e) { throw new HttpError(400, e instanceof z.ZodError ? z.prettifyError(e) : e instanceof Error ? e.message : 'Invalid value'); }
    }
    if (method === 'DELETE' && path === '/api/config') return sendJson(res, 200, { config: resetConfig() });
    if (method === 'POST' && path === '/api/session/clear') {
      const id = z.object({ sessionId: z.string() }).safeParse(await readJson(req));
      if (id.success) { sessions.clear(id.data.sessionId); chatLog.end(id.data.sessionId); }
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && path === '/api/reindex') {
      if (reindexing) throw new HttpError(409, 'A re-index is already running');
      reindexing = true;
      void queue.run(() => deps.reindex()).catch((e: unknown) => console.error('reindex failed:', e)).finally(() => { reindexing = false; });
      return sendJson(res, 202, { started: true });
    }
    if (method === 'POST' && path === '/api/chat') return chat(req, res);
    // The browser failed while showing an answer: keep it in that chat's log (the server side of the turn looked fine).
    if (method === 'POST' && path === '/api/client-error') {
      const body = ClientError.safeParse(await readJson(req));
      if (!body.success) throw new HttpError(400, 'Expected { sessionId, message }');
      const { sessionId, message, stack, question } = body.data;
      const lines = [`question: ${question ?? '(unknown)'}`, `error: ${message}`, ...(stack ? [`stack:\n${stack}`] : [])];
      chatLog.note(sessionId, 'BROWSER ERROR', lines.join('\n'));
      console.error(`browser error in chat ${sessionId.slice(0, 8)}: ${message}`);
      return sendJson(res, 200, { ok: true });
    }

    throw new HttpError(404, 'Not found');
  }

  async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = ChatBody.safeParse(await readJson(req));
    if (!parsed.success) throw new HttpError(400, `Message must be 1-${MAX_MESSAGE} characters.`);
    const { sessionId, message } = parsed.data;

    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (event: string, data: unknown): void => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };

    const abort = new AbortController();
    res.on('close', () => { if (!res.writableEnded) abort.abort(); }); // browser pressed Stop or left the page

    if (queue.length > 0) send('status', { text: `waiting for ${queue.length} other question${queue.length > 1 ? 's' : ''}…` });
    const started = Date.now();
    const debug = showDebug();
    let result: AskResult | undefined;
    let failure: unknown;
    try {
      await queue.run(async () => {
        if (abort.signal.aborted) return;
        const cfg = loadConfig();
        result = await ask(
          deps.graph, message,
          // Data answers: the typed blocks arrive first (rendered at once), then the summary streams as tokens.
          { onToken: (t) => send('token', { text: t }), onStatus: (m) => send('status', { text: m }), onEnvelope: (e) => send('envelope', debug ? e : publicEnvelope(e)) },
          sessions.history(sessionId), abort.signal,
        );
        if (!abort.signal.aborted) sessions.add(sessionId, message, result.answer, result.meta);
        if (debug) send('sources', {
          route: result.route,
          rewritten: result.standalone !== message ? result.standalone : undefined,
          tools: result.toolRuns.map((r) => ({ tool: r.tool, args: r.args, ...(r.error ? { error: r.error } : { output: r.output }) })),
          records: result.hits.map((h) => ({ type: h.doc.type, title: h.doc.title, score: Math.round(h.score * 100) / 100 })),
        });
        const seconds = Math.round((Date.now() - started) / 100) / 10;
        send('done', debug
          ? { seconds, model: cfg.chatModel, temperature: cfg.temperature, aborted: abort.signal.aborted, ...(result.perf ? { perf: perfSummary(result.perf) } : {}) }
          : { seconds, aborted: abort.signal.aborted });
      });
    } catch (e) {
      failure = e;
      if (!abort.signal.aborted) send('error', { message: friendly(e) });
    } finally {
      res.end();
      chatLog.write(sessionId, { question: message, result, error: failure, aborted: abort.signal.aborted, seconds: Math.round((Date.now() - started) / 100) / 10, model: loadConfig().chatModel });
    }
  }

  return new Promise((resolveP, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => {
      reject(e.code === 'EADDRINUSE' ? new Error(`Port ${port} is already in use. Set another with PORT=<number> in .env.`) : e);
    });
    server.listen(port, host, () => resolveP(server));
  });
}

/** The envelope without the developer parts (query pipelines, interpretation, notes). */
function publicEnvelope(e: Envelope): Envelope {
  return { blocks: e.blocks, interpretation: [], notes: [], queries: [] };
}

function friendly(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/ECONNREFUSED|fetch failed/i.test(m)) return 'Cannot reach Ollama. Is it running?';
  if (e instanceof PromptTooLargeError) return m; // already a plain explanation naming the setting to change
  return m.length > 300 ? m.slice(0, 300) + '…' : m;
}

export function lanAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((l) => l ?? []).filter((i) => i.family === 'IPv4' && !i.internal).map((i) => i.address);
}
