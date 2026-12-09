/**
 * Solved questions shown to the model as examples, chosen per question by meaning (dynamic few-shot). Knowledge stays
 * in data: a question the bot got wrong is fixed by adding the question with its right form, not by a prompt rule.
 *
 * The bank:
 *  - tests/cases.json: active cases of split "tuned" with a form (held-out and paraphrase cases are never examples, so
 *    they keep measuring questions the bot has not seen);
 *  - config/examples.json (optional): [{ id, q, form }], reviewed questions from the chat logs.
 *
 * The most similar questions (embedding of the question, cosine >= exampleMinScore) go into the read and the pick
 * prompts, in the user message, so the system prompt stays the same and Ollama reuses its cache.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Config } from '../config.js';
import { embed } from '../llm.js';
import { getMetric } from '../metrics/catalog.js';
import { FormSchema, type Form } from './form.js';

export interface Example { id: string; q: string; form: Form }
export interface Similar { example: Example; score: number }

export const CASES_PATH = resolve(process.cwd(), 'tests', 'cases.json');
export const EXAMPLES_PATH = resolve(process.cwd(), 'config', 'examples.json');

interface RawCase { id?: string; q?: string; split?: string; status?: string; form?: unknown }

function parse(raw: RawCase[], take: (c: RawCase) => boolean): Example[] {
  const out: Example[] = [];
  for (const c of raw) {
    if (!c.id || !c.q || !c.form || !take(c)) continue;
    const form = FormSchema.safeParse(c.form);
    if (form.success) out.push({ id: c.id, q: c.q, form: form.data });
  }
  return out;
}

/** The example bank, read from disk (see the file comment). */
export function loadExamples(casesPath = CASES_PATH, examplesPath = EXAMPLES_PATH): Example[] {
  const out: Example[] = [];
  if (existsSync(casesPath)) {
    const file = JSON.parse(readFileSync(casesPath, 'utf8')) as { cases?: RawCase[] };
    out.push(...parse(file.cases ?? [], (c) => (c.split ?? 'tuned') === 'tuned' && (c.status ?? 'active') === 'active'));
  }
  if (existsSync(examplesPath)) out.push(...parse(JSON.parse(readFileSync(examplesPath, 'utf8')) as RawCase[], () => true));
  return out;
}

const RECORD_WORD = { task: 'task', domain: 'website', user: 'person', poc: 'POC', annotation: 'annotation' } as const;

/** One line saying what a form counts, in the words the prompts use: "metric:open (Open domains); filters: developer = Ajay". */
export function describeForm(f: Form): string {
  if (f.intent === 'record') return `details of ${f.records.map((r) => `${RECORD_WORD[r.kind]} ${r.key}`).join(', ') || 'a named record'}`;
  if (f.intent === 'search') return 'a search of the project texts';
  if (f.intent === 'unsupported') return 'not answerable from the TMS data';
  if (f.intent === 'clarify') return 'ask the user what they mean';
  const m = getMetric(f.metric);
  const parts = [`metric:${f.metric}${m ? ` (${m.label})` : ''}`];
  if (f.filters.length) parts.push(`filters: ${f.filters.map((x) => `${x.field} ${x.op === 'eq' ? '=' : x.op} ${x.value}`).join(', ')}`);
  if (f.show === 'list') parts.push('list');
  const by = [f.groupBy, ...f.groupByExtra].filter(Boolean);
  if (by.length) parts.push(`per ${by.join(', ')}`);
  if (f.timeBucket) parts.push(`per ${f.timeBucket}`);
  if (f.period || f.from || f.to) parts.push(`period ${f.period || `${f.from}..${f.to}`}${f.dateField ? ` on ${f.dateField} date` : ''}`);
  if (f.sortBy) parts.push(`sorted ${f.sortBy}${f.limit ? `, top ${f.limit}` : ''}`);
  return parts.join('; ');
}

/** The examples as prompt lines, or nothing when there are none. */
export function examplesBlock(similar: readonly Similar[]): string[] {
  if (!similar.length) return [];
  return [
    'SIMILAR QUESTIONS ALREADY ANSWERED (checked by a person; a guide to how such words are counted, not a template: the question decides)',
    ...similar.map((s) => `- "${s.example.q}" -> ${describeForm(s.example.form)}`),
  ];
}

export type QuestionEmbedder = (texts: string[]) => Promise<number[][]>;

const dot = (a: number[], b: number[]): number => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);

export class ExampleBank {
  private vectors: Promise<number[][]> | undefined;
  constructor(private readonly embedder: QuestionEmbedder, readonly examples: readonly Example[]) {}

  private index(): Promise<number[][]> {
    this.vectors ??= this.embedder(this.examples.map((e) => e.q));
    this.vectors.catch(() => { this.vectors = undefined; });
    return this.vectors;
  }

  /** The k examples closest to the question with score >= min; `skip` leaves some out (the case under test). */
  async similar(question: string, k: number, min: number, skip: (e: Example) => boolean = () => false): Promise<Similar[]> {
    if (k <= 0 || !this.examples.length) return [];
    const [all, [q]] = await Promise.all([this.index(), this.embedder([question])]);
    return this.examples.map((example, i) => ({ example, score: dot(q ?? [], all[i] ?? []) }))
      .filter((s) => s.score >= min && !skip(s.example))
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }
}

let shared: { key: string; bank: ExampleBank } | undefined;

/** The process-wide example bank for the configured embedding model (questions are compared with questions). */
export function exampleBankFor(cfg: Config): ExampleBank {
  const key = `${cfg.baseUrl}|${cfg.embedModel}`;
  if (!shared || shared.key !== key) shared = { key, bank: new ExampleBank((texts) => embed(cfg, texts, 'query'), loadExamples()) };
  return shared.bank;
}
