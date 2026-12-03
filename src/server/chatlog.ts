import { appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { perfSummary } from '../perf/metrics.js';
import type { AskResult } from '../graph/graph.js';

/** CHAT_LOG=false turns logging off; CHAT_LOG_DIR changes where files go (default logs/chats). */
export const chatLogEnabled = (): boolean => !/^(0|false|off|no)$/i.test(process.env['CHAT_LOG'] ?? 'true');
const logDir = (): string => resolve(process.cwd(), process.env['CHAT_LOG_DIR'] ?? join('logs', 'chats'));

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
/** Local time, e.g. 2026-12-01 14:05:09 */
const stamp = (d = new Date()): string =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const json = (v: unknown, max = 4000): string => {
  const s = JSON.stringify(v, null, 2) ?? 'undefined';
  return s.length > max ? `${s.slice(0, max)}\n…(${s.length - max} more chars)` : s;
};
const indent = (s: string, by = '    '): string => s.split('\n').map((l) => by + l).join('\n');

export interface TurnLog {
  question: string;
  result?: AskResult | undefined;
  error?: unknown;
  aborted?: boolean;
  seconds: number;
  model: string;
}

/**
 * One human-readable file per chat: logs/chats/<date>/<time>_<id>.log. Every question in that chat is appended
 * with its time, the plan, each query that ran (and any error), notes, the answer and the timings, so a bad reply
 * can be traced later. Logging never breaks a reply.
 */
export class ChatLog {
  private readonly files = new Map<string, string>();
  private readonly turns = new Map<string, number>();

  private fileFor(chatId: string, source: string): string {
    let file = this.files.get(chatId);
    if (file) return file;
    const now = new Date();
    const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const dir = join(logDir(), day);
    mkdirSync(dir, { recursive: true });
    file = join(dir, `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}_${chatId.slice(0, 8)}.log`);
    appendFileSync(file, `NEW CHAT  ${stamp(now)}  id=${chatId}  source=${source}\n${'='.repeat(78)}\n`, 'utf8');
    this.files.set(chatId, file);
    return file;
  }

  /** Forget a chat (the next message with this id starts a new file). */
  end(chatId: string): void {
    this.files.delete(chatId);
    this.turns.delete(chatId);
  }

  /** A free-form entry in the chat's file, e.g. an error the browser hit while showing an answer. */
  note(chatId: string, title: string, body: string, source = 'web'): void {
    if (!chatLogEnabled()) return;
    try {
      appendFileSync(this.fileFor(chatId, source), `\n[${title}] ${stamp()}\n${indent(body)}\n${'-'.repeat(78)}\n`, 'utf8');
    } catch (e) {
      console.error('chat log write failed:', e instanceof Error ? e.message : e);
    }
  }

  write(chatId: string, t: TurnLog, source = 'web'): void {
    if (!chatLogEnabled()) return;
    try {
      const file = this.fileFor(chatId, source);
      const n = (this.turns.get(chatId) ?? 0) + 1;
      this.turns.set(chatId, n);
      appendFileSync(file, formatTurn(n, t), 'utf8');
    } catch (e) {
      console.error('chat log write failed:', e instanceof Error ? e.message : e);
    }
  }
}

function formatTurn(n: number, t: TurnLog): string {
  const r = t.result;
  const status = t.error ? 'ERROR' : t.aborted ? 'STOPPED' : 'OK';
  const L: string[] = [`\n[#${n}] ${stamp()}  ${status}  ${t.seconds}s  model=${t.model}${r ? `  route=${r.route}` : ''}`, `USER: ${t.question}`];
  if (r) {
    if (r.standalone && r.standalone !== t.question) L.push(`UNDERSTOOD AS: ${r.standalone}`);
    if (r.plan) L.push('PLAN:', indent(json(r.plan, 6000)));
    if (r.attempts !== undefined) L.push(`PLANNER ATTEMPTS: ${r.attempts}`);
    const plannerTokens = r.perf?.llm.filter((l) => l.stage === 'understand' && l.promptTokens !== undefined).map((l) => l.promptTokens);
    if (plannerTokens?.length) L.push(`PLANNER PROMPT TOKENS: ${plannerTokens.join(', ')}`);
    if (r.problems?.length) L.push('PLANNER PROBLEMS:', ...r.problems.map((p) => `  - ${p}`));
    if (r.clarify) L.push(`CLARIFY: ${r.clarify.question} [${r.clarify.options.join(' | ')}]`);
    r.toolRuns.forEach((tr, i) => {
      L.push(`QUERY ${i + 1}: ${tr.tool}${tr.error ? '  ** FAILED **' : ''}`, indent(`args: ${json(tr.args, 6000)}`));
      if (tr.notes?.length) L.push(indent(`notes: ${tr.notes.join('; ')}`));
      if (tr.error) L.push(indent(`error: ${tr.error}`));
      else if (tr.output) L.push(indent(`result: ${json(tr.output, 3000)}`));
    });
    if (r.envelope) {
      if (r.envelope.interpretation.length) L.push(`INTERPRETED AS: ${r.envelope.interpretation.join(' · ')}`);
      if (r.envelope.notes.length) L.push('NOTES:', ...r.envelope.notes.map((x) => `  - ${x}`));
      r.envelope.queries.forEach((q) => L.push(`PIPELINE (${q.purpose}):`, indent(`db.${q.collection}.aggregate(${JSON.stringify(q.pipeline)})`)));
    }
    if (r.hits.length) L.push('RECORDS:', ...r.hits.map((h) => `  ${h.score.toFixed(2)} [${h.doc.type}] ${h.doc.title}`));
    L.push('ANSWER:', indent(r.answer || '(empty)'));
    if (r.perf) L.push(`PERF: ${perfSummary(r.perf)}`);
  }
  if (t.error) L.push(`ERROR: ${t.error instanceof Error ? (t.error.stack ?? t.error.message) : String(t.error)}`);
  return L.join('\n') + `\n${'-'.repeat(78)}\n`;
}
