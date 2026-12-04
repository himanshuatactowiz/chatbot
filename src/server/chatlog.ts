/**
 * One readable file per chat: logs/chats/<date>/<time>_<id>.log. Each question is written with the form the model
 * filled (and what it read in the question first), any problems found in it, the MongoDB pipelines that ran and the answer, so a wrong reply can be traced to
 * the step that went wrong (understanding vs metric). CHAT_LOG=false turns it off; CHAT_LOG_DIR moves it.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AskResult } from '../ask.js';
import { compactForm } from '../understand/form.js';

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
