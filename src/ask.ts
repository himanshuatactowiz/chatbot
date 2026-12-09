/**
 * The whole question -> answer flow, as one plain function:
 *
 *   understandQuestion: read (model: the intent) -> match (code: candidates by meaning) -> pick (model: metric and
 *                       filters from the candidates) -> verify + check (code); a failed check asks the user
 *   then:               run (MongoDB) -> answer (templates)
 *
 * The choice goes back to the model once if it was wrong. Ambiguous questions get a clarifying question;
 * questions no metric answers get "I can't answer that yet" (and are logged to data/unanswered.jsonl).
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Db, Document } from 'mongodb';
import { clarifyAnswer, messageAnswer, metricAnswer, recordAnswer, type Answer, type CompanionCount } from './answer.js';
import { loadConfig } from './config.js';
import type { CallTiming } from './llm.js';
import { baseOf, datesOf, dimsOf, getMetric, METRICS } from './metrics/catalog.js';
import { runMetric, type MetricResult } from './metrics/run.js';
import { searchDocs } from './rag/search.js';
import { recordCards, type RecordRef } from './records.js';
import { ClarifyError, findHints, type Hints, type Refs, UnknownValueError } from './refs.js';
import type { StoredDoc } from './rag/index.js';
import { checkForm, FormProblem, type MetricQuery, type ResolvedFilter } from './understand/check.js';
import { emptyForm, type Form } from './understand/form.js';
import { exampleBankFor, type Example, type Similar } from './understand/examples.js';
import { baseFor, matcherFor, unmatched, type Matched } from './understand/match.js';
import { read, tidyReading, type Reading } from './understand/read.js';
import { agree, pickMany, type Choice, type PickInput } from './understand/understand.js';
import { buildForm, listPrevious, recordsForm, type Applies } from './understand/verify.js';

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
  reading?: Reading;
  /** Model calls used (read + pick). */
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
  /** The form the question became (after the checks in verify.ts). */
  form: Form;
  /** What the model read in the question (step 1), for logs and tests. */
  reading?: Reading | undefined;
  /** The checked metric query, when the form is a metric question that passed the checks. */
  query?: MetricQuery | undefined;
  hints: Hints;
  /**
   * ok: the form passed the checks and will be answered (it may itself be a clarify / unsupported form);
   * clarify: the question names an ambiguous person or an unknown value, or nothing in the catalog means what it says;
   * refused: the form failed the checks and there was nothing close to offer (answer says "I couldn't match…").
   */
  outcome: 'ok' | 'clarify' | 'refused';
  /** The reply for clarify / refused. */
  answer?: Answer;
  /** Model calls used (read + pick). */
  attempts: number;
  problems: string[];
  fixes: string[];
  calls: CallTiming[];
  /** The candidates code found (step 2) and the model's choice on each attempt (step 3), for logs. */
  matched?: Matched | undefined;
  choices: Choice[];
  /** The solved questions shown to the model as examples. */
  examples: Similar[];
  /** How many picks gave the form that was used, of how many (pickSamples). */
  votes?: [number, number] | undefined;
}

export interface UnderstandOptions {
  previous?: Previous | undefined;
  signal?: AbortSignal | undefined;
  onStatus?: ((text: string) => void) | undefined;
  /** Examples not to show (tests/forms.ts leaves out the case under test). */
  skipExample?: ((e: Example) => boolean) | undefined;
}

/** Labels of the closest catalog entries, for "Which of these do you mean?". */
function closest(m: Matched, items = m.items): string[] {
  const labels = [...items.flatMap((i) => i.candidates.map((c) => c.entry.label)), ...m.metrics.map((c) => c.entry.label)];
  return [...new Set(labels)].slice(0, 4);
}

/**
 * Question -> checked form, intent first:
 *   read (model: what the user wants, in plain terms) -> match (code: catalog entries close in meaning)
 *   -> pick (model: metric and filters, only from those candidates) -> verify + check (code); a failed check asks the user.
 * Used by ask() and by tests/forms.ts, so the runner measures exactly what production does.
 */
export async function understandQuestion(ctx: Context, question: string, opts: UnderstandOptions = {}): Promise<Understood> {
  const cfg = loadConfig();
  const hints = await findHints(question, ctx.refs);
  const groundText = groundOf(question, opts.previous);
  const problems: string[] = [];
  const fixes: string[] = [];
  const calls: CallTiming[] = [];
  const onCall = (t: CallTiming): void => { calls.push(t); };
  const choices: Choice[] = [];
  let matched: Matched | undefined;
  let votes: [number, number] | undefined;
  opts.onStatus?.('understanding the question…');
  // Solved questions like this one, shown to the model (a failure to find them never stops the answer).
  const examples = cfg.examplesK
    ? await exampleBankFor(cfg).similar(question, cfg.examplesK, cfg.exampleMinScore, opts.skipExample).catch(() => [])
    : [];
  const raw = await read(cfg, { question, previous: opts.previous, examples }, opts.signal, onCall);
  // What the reading put in the wrong place (a name as a condition, a breakdown as a condition…), from the database.
  const people = (await ctx.refs.people()).map((p) => p.name);
  const personSet = new Set(people.map((p) => p.toLowerCase()));
  const tidy = tidyReading(raw, { question, people, codes: hints.codes });
  const reading = tidy.reading;
  fixes.push(...tidy.fixes);
  let form: Form = emptyForm('unsupported');
  const result = (outcome: Understood['outcome'], extra: { query?: MetricQuery | undefined; answer?: Answer } = {}): Understood =>
    ({ form, reading, hints, outcome, attempts: calls.length, problems, fixes, calls, matched, choices, examples, votes, ...extra });
  const checked = async (): Promise<Understood> => {
    try {
      return result('ok', { query: await checkFilled(ctx, form, groundText, hints) });
    } catch (e) {
      const userError = userErrorAnswer(e);
      if (userError) return result('clarify', { answer: userError });
      // A details question that names no record we know: ask which one, never fail.
      if (e instanceof FormProblem && form.intent === 'record') {
        problems.push(e.message);
        return result('clarify', { answer: clarifyAnswer('Which task (project code), website or person do you mean?', []) });
      }
      throw e;
    }
  };

  // Answers that need no choice of metric.
  if (reading.followUp === 'list_previous' && opts.previous?.form.intent === 'metric') {
    form = listPrevious(opts.previous.form);
    fixes.push('listed the previous answer');
    return checked();
  }
  if (reading.followUp === 'list_previous') {
    return result('clarify', { answer: messageAnswer('clarify', "I don't have an earlier answer to list here. Which items should I list (for example \"list the domains in QA Running\")?") });
  }
  if (reading.kind === 'details') {
    form = recordsForm(reading);
    // The reading named no record: the codes and websites written in the question are the records.
    if (!form.records.length) { form.records = recordRefs(form, hints); if (form.records.length) fixes.push('records from the codes and websites in the question'); }
    return checked();
  }
  if (reading.kind === 'search') { form = emptyForm('search'); return checked(); }
  if (reading.kind === 'other') { form = emptyForm('unsupported'); return checked(); }

  matched = await matcherFor(cfg).match(reading, { coverMargin: cfg.coverMargin, unitMargin: cfg.unitMargin, lexicalWeight: cfg.lexicalWeight, breakdownMinScore: cfg.breakdownMinScore });
  if (matched.inferredBreakdown) {
    const b = matched.inferredBreakdown;
    fixes.push(`breakdown named no field: "${b.phrase}" is closest to ${b.field} (${b.score.toFixed(2)})`);
  }
  const lost = unmatched(matched, cfg.conditionMinScore);
  if (lost.length) {
    const options = closest(matched, lost);
    logUnanswered(question, form);
    if (options.length) return result('clarify', { answer: clarifyAnswer(`I'm not sure what you mean by "${lost[0]?.text ?? question}". Which of these?`, options) });
    return result('refused', { answer: messageAnswer('unsupported', `I couldn't match that question to something I can count reliably, so I won't guess. ${CAN_DO}`) });
  }

  opts.onStatus?.('choosing what to count…');
  const input: PickInput = { question, reading, matched, previous: opts.previous, examples };
  const found = matched;
  const picked = await pickMany(cfg, input, cfg.pickSamples, opts.signal, onCall, baseFor(found));
  choices.push(...picked);
  // No repair call: in the 2026-12-04 eval a second pick fixed 3 of 12 forms and turned 5 into a wrong answer. A form
  // that fails the checks is asked about instead. Several picks that disagree are asked about too (agree() in understand.ts).
  try {
    const applies = await applicability(ctx.refs, found, picked);
    const agreed = agree(picked, (c) => buildForm(c, reading, found, opts.previous?.form, { filterSwapMargin: cfg.filterSwapMargin, isPerson: (t) => personSet.has(t.toLowerCase()), applies }), cfg.agreement);
    votes = agreed.votes;
    if (agreed.ask) {
      logUnanswered(question, agreed.verified.form);
      problems.push(`the picks disagreed (${agreed.votes[0]} of ${agreed.votes[1]} agree)`);
      return result('clarify', { answer: clarifyAnswer('I can read that in more than one way. Which do you mean?', agreed.ask) });
    }
    if (agreed.votes[0] < agreed.votes[1]) fixes.push(`${agreed.votes[0]} of ${agreed.votes[1]} picks agreed on this form`);
    const v = agreed.verified;
    fixes.push(...v.fixes);
    form = v.form;
    // The model says nothing it was offered means an item: ask, as when nothing came close.
    if (v.unclear?.length) {
      logUnanswered(question, form);
      const first = v.unclear[0];
      const options = closest(found, v.unclear);
      if (options.length) return result('clarify', { answer: clarifyAnswer(`I'm not sure what you mean by "${first?.text ?? question}". Which of these?`, options) });
      return result('refused', { answer: messageAnswer('unsupported', `I don't know "${first?.text ?? question}", so I won't guess. ${CAN_DO}`) });
    }
    if (v.ask) return result('clarify', { answer: clarifyAnswer(v.ask.question, v.ask.options) });
    if (v.problem) throw new FormProblem(v.problem);
    return result('ok', { query: await checkFilled(ctx, form, groundText, hints) });
  } catch (e) {
    if (e instanceof FormProblem || (e instanceof UnknownValueError && form.intent === 'metric')) problems.push((e as Error).message);
    const userError = userErrorAnswer(e);
    if (userError) return result('clarify', { answer: userError });
    if (e instanceof FormProblem) {
      logUnanswered(question, form);
      // Ask instead of refusing: the user picks among the closest entries, the bot never guesses.
      const options = closest(found);
      if (options.length) return result('clarify', { answer: clarifyAnswer("I'm not sure which number you mean. Which of these?", options) });
      return result('refused', { answer: messageAnswer('unsupported', `I couldn't match that question to something I can count reliably, so I won't guess. ${CAN_DO}`) });
    }
    throw e;
  }
}

export async function ask(ctx: Context, question: string, opts: AskOptions = {}): Promise<AskResult> {
  const started = Date.now();
  const u = await understandQuestion(ctx, question, opts);
  const done = (answer: Answer, pipelines: Document[][] = []): AskResult =>
    ({ answer, form: u.form, ...(u.reading ? { reading: u.reading } : {}), attempts: u.attempts, problems: u.problems, fixes: u.fixes, pipelines, seconds: (Date.now() - started) / 1000 });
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

/**
 * Which fields the rows of the metrics this question could use can have, from the database (refs.fieldApplies): every
 * metric among the items' candidates and the picks, with their base metrics, against every field among the items'
 * candidates. Read before the forms are built, so building stays free of the database.
 */
async function applicability(refs: Refs, matched: Matched, choices: readonly Choice[]): Promise<Applies> {
  const cands = matched.items.flatMap((i) => i.candidates);
  const ids = new Set<string>([...choices.map((c) => c.metric), ...cands.filter((c) => c.entry.kind === 'metric').map((c) => c.entry.id), baseFor(matched) ?? ''].filter(Boolean));
  for (const id of [...ids]) { const b = baseOf(getMetric(id)?.unit ?? '')?.id; if (b) ids.add(b); }
  const fields = new Set(cands.filter((c) => c.entry.kind === 'value' || c.entry.kind === 'field').map((c) => c.entry.id));
  const known = new Map<string, boolean | undefined>();
  await Promise.all([...ids].flatMap((id) => {
    const metric = getMetric(id);
    if (!metric) return [];
    const dims = dimsOf(metric);
    return [...fields].filter((f) => dims[f]).map(async (f) => { known.set(`${id}|${f}`, await refs.fieldApplies(metric, dims[f]?.path ?? '')); });
  }));
  return (metricId, dimId) => known.get(`${metricId}|${dimId}`);
}
