/**
 * The whole question -> answer flow, as one plain function:
 *
 *   hints (no model) -> understand (model fills the form) -> check (code) -> run (MongoDB) -> answer (templates)
 *
 * The form goes back to the model once if it was filled wrongly. Ambiguous questions get a clarifying question;
 * questions no metric answers get "I can't answer that yet" (and are logged to data/unanswered.jsonl).
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Db, Document } from 'mongodb';
import { clarifyAnswer, messageAnswer, metricAnswer, recordAnswer, type Answer, type PageCount } from './answer.js';
import { loadConfig } from './config.js';
import { METRICS, PAGES, WHOLE_SYSTEM } from './metrics/catalog.js';
import { runMetric, type MetricResult } from './metrics/run.js';
import { searchDocs } from './rag/search.js';
import { recordCards, type RecordRef } from './records.js';
import { ClarifyError, UnknownValueError, type Refs } from './refs.js';
import type { StoredDoc } from './types.js';
import { checkForm, FormProblem, type MetricQuery } from './understand/check.js';
import type { Form } from './understand/form.js';
import { findHints, type Hints } from './understand/hints.js';
import { verifyForm } from './understand/verify.js';
import { understand } from './understand/understand.js';

export interface Context { db: Db; refs: Refs; docs: () => readonly StoredDoc[] }

export interface Previous { question: string; form: Form }

export interface AskOptions {
  previous?: Previous | undefined;
  onStatus?: (text: string) => void;
  /** Streamed text of a document-search answer. */
  onToken?: (text: string) => void;
  signal?: AbortSignal;
}

export interface AskResult {
  answer: Answer;
  form?: Form;
  /** Model calls used to fill the form (1, or 2 after a repair). */
  attempts: number;
  /** Problems found in the forms the model wrote (for the log). */
  problems: string[];
  /** Clean-ups applied to the model's form (understand/verify.ts), for the log. */
  fixes: string[];
  pipelines: Document[][];
  seconds: number;
}

const UNANSWERED = resolve(process.cwd(), 'data', 'unanswered.jsonl');

/** What the bot can answer, for refusals and /api/capabilities. */
export function capabilities(): { label: string; aliases: readonly string[]; description: string }[] {
  return METRICS.map((m) => ({ label: m.label, aliases: m.aliases, description: m.description }));
}

const CAN_DO = `I can count, list and break down (per developer, TL, status, month…): ${METRICS.map((m) => m.label).join(', ')}. I can also show the details of a task (project code), a website or a person.`;

function logUnanswered(question: string, form: Form | undefined): void {
  if (process.env['NO_QUERY_LOG']) return;
  try {
    mkdirSync(resolve(process.cwd(), 'data'), { recursive: true });
    appendFileSync(UNANSWERED, `${JSON.stringify({ at: new Date().toISOString(), question, form })}\n`, 'utf8');
  } catch { /* logging never breaks a reply */ }
}

/** Records the form names, else those recognised in the question. */
function recordRefs(form: Form, hints: Hints | undefined): RecordRef[] {
  if (form.records.length) return form.records;
  return [
    ...(hints?.codes ?? []).map((key) => ({ kind: 'task' as const, key })),
    ...(hints?.sites ?? []).map((key) => ({ kind: 'domain' as const, key })),
  ];
}

interface FormRun { answer: Answer; pipelines: Document[][] }

/**
 * When a domain count names no page, the same count on every other dashboard page (those above 0), so a number
 * read off any page can be found in the answer: "Terminated 219 · R&D Tasks page 13".
 */
async function perPageCounts(ctx: Context, q: MetricQuery, r: MetricResult): Promise<PageCount[]> {
  if (q.page || q.metric.collection !== 'domains' || r.kind !== 'count') return [];
  const pages = PAGES.filter((p) => p.id !== WHOLE_SYSTEM);
  const counts = await Promise.all(pages.map(async (page) => {
    const { result } = await runMetric(ctx.db, ctx.refs, { ...q, page });
    return { label: page.label, rows: result.kind === 'count' ? result.rows : 0 };
  }));
  return counts.filter((c) => c.rows > 0);
}

/**
 * Answers a filled form: everything after the model. Tests call this directly with a known form, so the metrics,
 * checks and answers are verified without a model.
 */
export async function answerForm(ctx: Context, form: Form, question: string, opts: { groundText?: string; hints?: Hints; onToken?: (t: string) => void; signal?: AbortSignal } = {}): Promise<FormRun> {
  switch (form.intent) {
    case 'metric': {
      const q = await checkForm(form, ctx.refs, opts.groundText ?? question);
      const { result, pipelines } = await runMetric(ctx.db, ctx.refs, q);
      return { answer: metricAnswer(q, result, await ctx.refs.excludedCount(), await perPageCounts(ctx, q, result)), pipelines };
    }
    case 'record': {
      const refs = recordRefs(form, opts.hints);
      if (!refs.length) throw new FormProblem('intent is "record" but no project code, website or person was given in records.');
      return { answer: recordAnswer(await recordCards(ctx.db, ctx.refs, refs)), pipelines: [] };
    }
    case 'search': {
      const docs = ctx.docs();
      if (!docs.length) return { answer: messageAnswer('search', "The project records aren't indexed, so I can't search them yet."), pipelines: [] };
      const { text } = await searchDocs(loadConfig(), docs, question, opts.onToken ?? (() => undefined), opts.signal);
      return { answer: messageAnswer('search', text ? `${text}\n\n_From the project records (a search, not a verified count)._` : "I couldn't find anything about that in the project records."), pipelines: [] };
    }
    case 'clarify':
      return { answer: clarifyAnswer(form.clarification || "I'm not sure which number you mean. Which one do you mean?", form.options), pipelines: [] };
    default:
      logUnanswered(question, form);
      return { answer: messageAnswer('unsupported', `I can't answer that yet. ${CAN_DO}`), pipelines: [] };
  }
}

/** A question the user must answer (ambiguous person) or a name / value that doesn't exist, as an answer. */
export function userErrorAnswer(e: unknown): Answer | undefined {
  if (e instanceof ClarifyError) return clarifyAnswer(e.question, e.options);
  if (e instanceof UnknownValueError) return messageAnswer('clarify', e.message, e.options);
  return undefined;
}

/** Values in the previous form count as "named" in a follow-up ("and last month?" keeps "Ajay Chauhan"). */
const groundOf = (question: string, prev: Previous | undefined): string =>
  [question, prev?.question ?? '', ...(prev?.form.filters.map((f) => f.value) ?? [])].join(' ');

export async function ask(ctx: Context, question: string, opts: AskOptions = {}): Promise<AskResult> {
  const started = Date.now();
  const cfg = loadConfig();
  const hints = await findHints(question, ctx.refs);
  const groundText = groundOf(question, opts.previous);
  const problems: string[] = [];
  opts.onStatus?.('understanding the question…');
  const fixes: string[] = [];
  let form = await understand(cfg, { question, hints, previous: opts.previous }, opts.signal);
  let attempts = 1;
  const done = (answer: Answer, pipelines: Document[][] = []): AskResult => ({ answer, form, attempts, problems, fixes, pipelines, seconds: (Date.now() - started) / 1000 });

  for (;;) {
    try {
      const v = verifyForm(form, question, hints, opts.previous?.form, opts.previous?.question);
      fixes.push(...v.fixes);
      form = v.form;
      if (v.problem) throw new FormProblem(v.problem);
      opts.onStatus?.(form.intent === 'search' ? 'searching the project records…' : 'counting…');
      const r = await answerForm(ctx, form, question, { groundText, hints, ...(opts.onToken ? { onToken: opts.onToken } : {}), ...(opts.signal ? { signal: opts.signal } : {}) });
      return done(r.answer, r.pipelines);
    } catch (e) {
      const fixable = e instanceof FormProblem || (e instanceof UnknownValueError && form.intent === 'metric');
      if (fixable) problems.push((e as Error).message);
      if (fixable && attempts < 2) {
        opts.onStatus?.('checking the question again…');
        form = await understand(cfg, { question, hints, previous: opts.previous, repair: { form, problem: (e as Error).message } }, opts.signal);
        attempts++;
        continue;
      }
      const userError = userErrorAnswer(e);
      if (userError) return done(userError);
      if (e instanceof FormProblem) {
        logUnanswered(question, form);
        return done(messageAnswer('unsupported', `I couldn't match that question to something I can count reliably, so I won't guess. ${CAN_DO}`));
      }
      throw e;
    }
  }
}
