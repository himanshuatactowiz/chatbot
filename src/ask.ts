/**
 * The whole question -> answer flow, as one plain function:
 *
 *   understandQuestion: hints (no model) -> understand (model fills the form) -> verify + check (code), one repair
 *   then:               run (MongoDB) -> answer (templates)
 *
 * The form goes back to the model once if it was filled wrongly. Ambiguous questions get a clarifying question;
 * questions no metric answers get "I can't answer that yet" (and are logged to data/unanswered.jsonl).
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Db, Document } from 'mongodb';
import { clarifyAnswer, messageAnswer, metricAnswer, recordAnswer, type Answer, type CompanionCount } from './answer.js';
import { loadConfig } from './config.js';
import type { CallTiming } from './llm.js';
import { datesOf, dimsOf, getMetric, METRICS } from './metrics/catalog.js';
import { runMetric, type MetricResult } from './metrics/run.js';
import { searchDocs } from './rag/search.js';
import { recordCards, type RecordRef } from './records.js';
import { ClarifyError, UnknownValueError, type Refs } from './refs.js';
import type { StoredDoc } from './types.js';
import { checkForm, FormProblem, type MetricQuery, type ResolvedFilter } from './understand/check.js';
import type { Form } from './understand/form.js';
import { findHints, type Hints } from './understand/hints.js';
import { semanticShortlist, shortlist, type Meaning } from './understand/shortlist.js';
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
export function recordRefs(form: Form, hints: Hints | undefined): RecordRef[] {
  if (form.records.length) return form.records;
  return [
    ...(hints?.codes ?? []).map((key) => ({ kind: 'task' as const, key })),
    ...(hints?.sites ?? []).map((key) => ({ kind: 'domain' as const, key })),
  ];
}

interface FormRun { answer: Answer; pipelines: Document[][] }

const YES = /^(yes|true)$/i;

/**
 * The metric's companion (metrics/types.ts) asked with the same question: the question's filters and period carry
 * over where the companion has the same field; the ones it cannot take are named in a note. Only for counts.
 */
async function companionCount(ctx: Context, q: MetricQuery, r: MetricResult): Promise<CompanionCount | undefined> {
  const c = q.metric.companion;
  const metric = c && getMetric(c.metric);
  if (!c || !metric || r.kind !== 'count') return undefined;
  const dims = dimsOf(metric);
  const notes: string[] = [];
  const filters: ResolvedFilter[] = [];
  for (const f of q.filters) {
    const d = dims[f.dim];
    if (d && d.path === f.path && d.kind === f.kind) filters.push(f);
    else notes.push(`not filtered by ${f.label}`);
  }
  for (const [id, value] of Object.entries(c.filters ?? {})) {
    const d = dims[id];
    if (!d) continue;
    const v = d.kind === 'bool' ? YES.test(value) : value;
    filters.push({
      dim: id, label: d.label, path: d.path, kind: d.kind, op: 'eq', values: [v], shown: [value],
      ...(d.compute ? { compute: d.compute, ...(d.needsTask ? { needsTask: true } : {}) } : {}),
    });
  }
  let period: MetricQuery['period'];
  if (q.period) {
    const field = Object.values(datesOf(metric)).find((d) => d.path === q.period?.field.path);
    if (field) period = { ...q.period, field };
    else notes.push(`not filtered by ${q.period.field.label} date`);
  }
  const { result } = await runMetric(ctx.db, ctx.refs, { metric, filters, show: 'count', limit: 0, notes: [], ...(period ? { period } : {}) });
  return { label: c.label, rows: result.kind === 'count' ? result.rows : 0, unit: metric.unit, notes };
}

/**
 * Answers a form whose metric query is already checked (understandQuestion did that): runs MongoDB and renders.
 */
async function answerChecked(ctx: Context, form: Form, query: MetricQuery | undefined, question: string, opts: { hints?: Hints | undefined; onToken?: (t: string) => void; signal?: AbortSignal | undefined }): Promise<FormRun> {
  switch (form.intent) {
    case 'metric': {
      const q = query as MetricQuery;
      const { result, pipelines } = await runMetric(ctx.db, ctx.refs, q);
      return { answer: metricAnswer(q, result, await ctx.refs.excludedCount(), await companionCount(ctx, q, result)), pipelines };
    }
    case 'record':
      return { answer: recordAnswer(await recordCards(ctx.db, ctx.refs, recordRefs(form, opts.hints))), pipelines: [] };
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

/** The checks after verify that can send the form back to the model: the metric query, or the records named. */
async function checkFilled(ctx: Context, form: Form, groundText: string, hints: Hints | undefined): Promise<MetricQuery | undefined> {
  if (form.intent === 'metric') return checkForm(form, ctx.refs, groundText);
  if (form.intent === 'record' && !recordRefs(form, hints).length) throw new FormProblem('intent is "record" but no project code, website or person was given in records.');
  return undefined;
}

/**
 * Answers a filled form: everything after the model. Tests call this directly with a known form, so the metrics,
 * checks and answers are verified without a model.
 */
export async function answerForm(ctx: Context, form: Form, question: string, opts: { groundText?: string; hints?: Hints; onToken?: (t: string) => void; signal?: AbortSignal } = {}): Promise<FormRun> {
  const query = await checkFilled(ctx, form, opts.groundText ?? question, opts.hints);
  return answerChecked(ctx, form, query, question, opts);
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

export interface Understood {
  /** The last form the model filled (after the clean-ups in verify.ts). */
  form: Form;
  /** The checked metric query, when the form is a metric question that passed the checks. */
  query?: MetricQuery | undefined;
  hints: Hints;
  /**
   * ok: the form passed the checks and will be answered (it may itself be a clarify / unsupported form);
   * clarify: the question names an ambiguous person or an unknown value (answer asks the user);
   * refused: the form still failed the checks after the repair (answer says "I couldn't match…").
   */
  outcome: 'ok' | 'clarify' | 'refused';
  /** The reply for clarify / refused. */
  answer?: Answer;
  attempts: number;
  problems: string[];
  fixes: string[];
  calls: CallTiming[];
}

export interface UnderstandOptions { previous?: Previous | undefined; signal?: AbortSignal | undefined; onStatus?: ((text: string) => void) | undefined }

/**
 * Question -> checked form: hints, the model, the clean-ups and checks, and one repair. Used by ask() and by
 * tests/forms.ts, so the runner measures exactly what production does.
 */
export async function understandQuestion(ctx: Context, question: string, opts: UnderstandOptions = {}): Promise<Understood> {
  const cfg = loadConfig();
  const hints = await findHints(question, ctx.refs);
  const groundText = groundOf(question, opts.previous);
  const problems: string[] = [];
  const fixes: string[] = [];
  const calls: CallTiming[] = [];
  const onCall = (t: CallTiming): void => { calls.push(t); };
  opts.onStatus?.('understanding the question…');
  // No metric alias in the question: look for metrics / filters close in meaning (embeddings) to guide the model.
  const words = shortlist(question);
  const meanings: Meaning[] = words.length ? [] : await semanticShortlist(cfg, question);
  let form = await understand(cfg, { question, hints, previous: opts.previous, meanings }, opts.signal, onCall);
  let attempts = 1;
  const result = (outcome: Understood['outcome'], extra: { query?: MetricQuery | undefined; answer?: Answer } = {}): Understood =>
    ({ form, hints, outcome, attempts, problems, fixes, calls, ...extra });

  for (;;) {
    try {
      const v = verifyForm(form, question, hints, opts.previous?.form, opts.previous?.question);
      fixes.push(...v.fixes);
      form = v.form;
      if (v.problem) throw new FormProblem(v.problem);
      return result('ok', { query: await checkFilled(ctx, form, groundText, hints) });
    } catch (e) {
      const fixable = e instanceof FormProblem || (e instanceof UnknownValueError && form.intent === 'metric');
      if (fixable) problems.push((e as Error).message);
      if (fixable && attempts < 2) {
        opts.onStatus?.('checking the question again…');
        form = await understand(cfg, { question, hints, previous: opts.previous, meanings, repair: { form, problem: (e as Error).message } }, opts.signal, onCall);
        attempts++;
        continue;
      }
      const userError = userErrorAnswer(e);
      if (userError) return result('clarify', { answer: userError });
      if (e instanceof FormProblem) {
        logUnanswered(question, form);
        // Ask instead of refusing when something in the catalog comes close: the user picks, the bot never guesses.
        const options = [...new Set([...words.map((c) => c.metric.label), ...meanings.filter((m) => m.kind === 'metric').map((m) => m.label)])].slice(0, 4);
        if (options.length) return result('clarify', { answer: clarifyAnswer("I'm not sure which number you mean. Which of these?", options) });
        return result('refused', { answer: messageAnswer('unsupported', `I couldn't match that question to something I can count reliably, so I won't guess. ${CAN_DO}`) });
      }
      throw e;
    }
  }
}

export async function ask(ctx: Context, question: string, opts: AskOptions = {}): Promise<AskResult> {
  const started = Date.now();
  const u = await understandQuestion(ctx, question, opts);
  const done = (answer: Answer, pipelines: Document[][] = []): AskResult =>
    ({ answer, form: u.form, attempts: u.attempts, problems: u.problems, fixes: u.fixes, pipelines, seconds: (Date.now() - started) / 1000 });
  if (u.answer) return done(u.answer);
  opts.onStatus?.(u.form.intent === 'search' ? 'searching the project records…' : 'counting…');
  try {
    const r = await answerChecked(ctx, u.form, u.query, question, { hints: u.hints, ...(opts.onToken ? { onToken: opts.onToken } : {}), signal: opts.signal });
    return done(r.answer, r.pipelines);
  } catch (e) {
    const userError = userErrorAnswer(e);
    if (userError) return done(userError);
    throw e;
  }
}
