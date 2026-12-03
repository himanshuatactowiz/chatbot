/**
 * Narration: after the data blocks are on screen, the model writes a short summary from a compact digest of the
 * results. It streams sentence by sentence, and a sentence containing a number that is not in the results (or in
 * the question) is dropped — the summary can never contradict the table.
 */
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import type { ModelConfig } from '../config/schema.js';
import { chatStream } from '../llm/ollama.js';
import type { QueryRun } from '../query/execute.js';
import { digest } from './envelope.js';

const PROMPT = `You summarise database results for the user in 1 to 3 short sentences.
- State the direct answer first (the number, or the top items), then at most one notable observation that is plainly visible in the data.
- Use only numbers that appear in DATA. Do not calculate new numbers. Do not repeat the whole table.
- If the user asked why two numbers differ, explain using what the queries show.
- No preamble, no markdown headings.`;

const NUM = /\d[\d,]*(?:\.\d+)?/g;
const norm = (s: string): string => String(Number(s.replace(/,/g, '')));

/** Every number in the data, plus rounded variants, plus numbers the user wrote. */
function allowedNumbers(runs: QueryRun[], question: string): Set<string> {
  const set = new Set<string>();
  const add = (s: string): void => { for (const m of s.matchAll(NUM)) { const n = Number(m[0].replace(/,/g, '')); set.add(String(n)); set.add(String(Math.round(n))); set.add(String(Math.round(n * 10) / 10)); } };
  for (const r of runs) { add(JSON.stringify(r.rows ?? [])); add(r.purpose); set.add(String(r.rows?.length ?? 0)); }
  add(question);
  return set;
}

/** True when every number in the sentence is backed by the data. */
export function supported(sentence: string, allowed: Set<string>): boolean {
  return [...sentence.matchAll(NUM)].every((m) => allowed.has(norm(m[0])));
}

/** Should a summary be written at all? Not for a single number (the card says it all). */
export function worthNarrating(runs: QueryRun[]): boolean {
  const ok = runs.filter((r) => !r.error);
  if (ok.length > 1) return true;
  const rows = ok[0]?.rows ?? [];
  return rows.length > 1;
}

/** True when a summary needs an LLM call (comparisons, "why" questions, or answerMode "llm"). */
export function shouldNarrateWithLlm(runs: QueryRun[], question: string, answerMode: ModelConfig['answerMode']): boolean {
  if (answerMode === 'template' || !worthNarrating(runs)) return false;
  if (answerMode === 'llm') return true;
  const ok = runs.filter((r) => !r.error);
  return ok.length > 1 || /\b(why|compare|differ|difference|vs|versus)\b/i.test(question);
}

/** Deterministic summary for a single-query table/ranking without an LLM call. */
export function templateSummary(runs: QueryRun[]): string | undefined {
  const ok = runs.filter((r) => !r.error);
  if (ok.length !== 1) return undefined;
  const rows = ok[0]?.rows ?? [];
  if (rows.length <= 1) return undefined;
  const keys = Object.keys(rows[0] ?? {});
  if (keys.length === 2) {
    const numKey = keys.find((k) => rows.every((r) => typeof r[k] === 'number'));
    const labelKey = keys.find((k) => k !== numKey && rows[0]?.[k] !== null && rows[0]?.[k] !== undefined && typeof rows[0]?.[k] !== 'object');
    if (numKey && labelKey) {
      const fmt = (r: Record<string, unknown>): string => `${String(r[labelKey])} (${r[numKey]})`;
      const top = rows.length === 2
        ? `Top: ${fmt(rows[0]!)}, then ${fmt(rows[1]!)}.`
        : `Top: ${fmt(rows[0]!)}, then ${fmt(rows[1]!)} and ${fmt(rows[2]!)}.`;
      return `${top} ${rows.length} rows.`;
    }
  }
  return `${rows.length} rows.`;
}

export async function narrate(
  cfg: ModelConfig, question: string, runs: QueryRun[], emit: ((t: string) => void) | undefined, signal?: AbortSignal, long = false,
): Promise<string> {
  const allowed = allowedNumbers(runs, question);
  let buffer = '';
  let out = '';
  const flush = (final: boolean): void => {
    for (;;) {
      const m = /[.!?](\s+|$)/.exec(buffer);
      if (!m || (!final && m.index + m[0].length >= buffer.length && m[1] === '')) break;
      const sentence = buffer.slice(0, m.index + 1).trim();
      buffer = buffer.slice(m.index + m[0].length);
      if (sentence && supported(sentence, allowed)) { const t = (out ? ' ' : '') + sentence; out += t; emit?.(t); }
    }
    if (final && buffer.trim()) { const s = buffer.trim(); buffer = ''; if (supported(s, allowed)) { const t = (out ? ' ' : '') + s; out += t; emit?.(t); } }
  };
  await chatStream('answer', cfg, [
    new SystemMessage(PROMPT),
    new HumanMessage(`QUESTION: ${question}\n\nDATA:\n${digest(runs)}`),
  ], {
    temperature: 0.1,
    numPredict: long ? cfg.summaryMaxTokens : Math.min(160, cfg.summaryMaxTokens),
    // Cut off mid-sentence -> continued (the number check above applies to the continued text too).
    continuations: cfg.maxContinuations,
  }, (t) => { buffer += t; flush(false); }, signal);
  flush(true);
  return out;
}
