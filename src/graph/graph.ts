/**
 * Question flow (no keyword routing — the model decides what kind of question it is):
 *
 *   extract (values in the question, as hints) -> rewrite (only genuine follow-ups; re-extracts if rewritten)
 *     -> understand (model writes a JSON plan)
 *     -> query:     verify (critic) -> compile + run -> [error / suspicious empty result -> understand again]
 *     -> person / hierarchy / kpi: dedicated capability
 *     -> text_lookup: vector search over the index -> model writes the answer from the records
 *     -> clarify / out_of_scope: ask the user / say what the bot covers
 *   -> respond (exact results are rendered without a model call in answerMode "template")
 *
 * Model calls per question: 1 (understand) for standalone analytics questions, +1 rewrite only for follow-ups that
 * need the conversation, +1 per self-correction round, +1 answer for text_lookup (or answerMode "llm").
 * Every step is timed (perf/metrics.ts) and the numbers go to data/query-log.jsonl.
 */
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import type { Db } from 'mongodb';
import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ClarifyError, ToolInputError, QueryEngine } from '../analytics/engine.js';
import { FILLER, Extractor, type Extracted } from '../analytics/extract.js';
import { groundArgs } from '../analytics/ground.js';
import { TOOL_BY_NAME } from '../analytics/tools.js';
import { loadConfig } from '../config/loader.js';
import type { ModelConfig } from '../config/schema.js';
import { search, type SearchHit } from '../index/store.js';
import { EmptyReplyError, chatInvoke, chatStream, embedQuery } from '../llm/ollama.js';
import { Metrics, timed, withMetrics, type PerfReport } from '../perf/metrics.js';
import { SpecCompiler, type SpecResult } from '../semantic/compile.js';
import { ExampleStore } from '../semantic/examples.js';
import { ENTITY_NAMES, describeDefinitions } from '../semantic/model.js';
import type { Plan } from '../semantic/spec.js';
import { PlanError, Understander } from '../semantic/understand.js';
import { verifySpec } from '../semantic/verify.js';
import type { StoredDoc } from '../types.js';
import { truncate } from '../util.js';
import { cannotQueryMessage, clarifyMessage, formatSpecResult, formatToolRuns } from './format.js';
import { DEFAULT_ANSWER_PROMPT } from './prompts.js';

export type Route = 'rag' | 'analytics';

export interface ToolRun {
  tool: string;
  args: unknown;
  output?: Record<string, unknown>;
  error?: string;
  /** Changes made to the model's plan so it matches the question (shown with the answer). */
  notes?: string[];
  /** A word that couldn't be mapped and the closest real values ("Did you mean…?"). */
  suggest?: { term: string; options: string[] };
}

export interface Clarification { question: string; options: string[] }

export interface GraphDeps {
  db: Db;
  engine: QueryEngine;
  getDocs: () => readonly StoredDoc[];
}

export interface Turn { role: 'user' | 'assistant'; content: string }

const State = Annotation.Root({
  question: Annotation<string>(),
  history: Annotation<Turn[]>({ reducer: (_a, b) => b, default: () => [] }),
  standalone: Annotation<string>({ reducer: (_a, b) => b, default: () => '' }),
  cfg: Annotation<ModelConfig>(),
  extracted: Annotation<Extracted | undefined>({ reducer: (_a, b) => b, default: () => undefined }),
  plan: Annotation<Plan | undefined>({ reducer: (_a, b) => b, default: () => undefined }),
  /** Problems with earlier plans, fed back to the model on the next attempt. */
  feedback: Annotation<{ plan: unknown; problem: string }[]>({ reducer: (_a, b) => b, default: () => [] }),
  attempts: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  /** Set when the current plan should be retried (error or suspicious result). */
  retry: Annotation<boolean>({ reducer: (_a, b) => b, default: () => false }),
  result: Annotation<SpecResult | undefined>({ reducer: (_a, b) => b, default: () => undefined }),
  toolRuns: Annotation<ToolRun[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  hits: Annotation<SearchHit[]>({ reducer: (_a, b) => b, default: () => [] }),
  clarify: Annotation<Clarification | undefined>({ reducer: (_a, b) => b, default: () => undefined }),
  answer: Annotation<string>({ reducer: (_a, b) => b, default: () => '' }),
});
type S = typeof State.State;

const onToken = (config: RunnableConfig | undefined): ((t: string) => void) | undefined => {
  const cb = config?.configurable?.['onToken'];
  return typeof cb === 'function' ? (cb as (t: string) => void) : undefined;
};
const onStatus = (config: RunnableConfig | undefined, msg: string): void => {
  const cb = config?.configurable?.['onStatus'];
  if (typeof cb === 'function') (cb as (m: string) => void)(msg);
};

/**
 * Words that only make sense with the previous turn: "and On-Hold?", "what about her?", "only the R&D ones".
 * Not "there" ("how many domains are there"), "this month/week/year" or relative "that" ("domains that are late").
 */
const FOLLOW_UP = /^(and|also|but|what about|how about|what if|then|so|ok|okay|now|only|just|same|instead)\b|\b(it|its|they|them|their|those|these|he|she|her|hers|his|him|same|again|instead|ones|previous|above|earlier|rather)\b|^(this|that)\b|\bthis(?!\s+(week|month|year|quarter))\b|\bthat (one|person|task|domain|project|website)\b|\b(as well|too)\W*$/i;
/** Words that say what a question is about (used with the extractor's entity detection). */
const SUBJECT = /\b(domains?|websites?|sites?|tasks?|projects?|people|persons?|users?|employees?|developers?|qa|annotations?|activity|kpis?|targets?|roles?|permissions?)\b/i;

/**
 * Does this message need the conversation to be understood (one rewrite model call)? Only with history, and only
 * when it refers back (pronouns, "and ...", "what about ...") or does not say what it is about. A message that names
 * its subject (domains/tasks/people..., or a person/project code plus a few words) is standalone and goes straight
 * to the planner. The old rule rewrote every message of 10 words or fewer.
 */
export function needsRewrite(q: string, ex?: Extracted): boolean {
  if (FOLLOW_UP.test(q)) return true;
  const words = q.trim().split(/\s+/).filter(Boolean);
  if (words.length > 10) return false;
  if (!ex) return true; // nothing known about the message: keep the safe behaviour
  const content = words.map((w) => w.toLowerCase().replace(/[^a-z0-9&-]/g, '')).filter((w) => w && !FILLER.has(w));
  const namesSubject = ex.entity !== undefined || SUBJECT.test(q);
  const anchored = ex.people.length > 0 || ex.codes.length > 0;
  return !(namesSubject || (anchored && content.length >= 2));
}

const EXPLAIN_PROMPT = `You explain how an earlier answer of this chatbot was produced. The chatbot answers from an internal task-management MongoDB with exact database queries; each earlier answer ends with an "Interpreted as" line that lists exactly what was counted.
Explain, briefly and concretely:
1. what the earlier answer counted (entity, conditions, dates), using its "Interpreted as" line;
2. if the user compares it with another number (e.g. the dashboard), the most likely reasons the two can differ, based on the counting rules below (different conditions, date ranges, records of deleted tasks, current vs historical status, timing of the data);
3. a precise follow-up question the user can ask to check.
Never invent numbers or facts that are not in the conversation or the rules. If the earlier answer applied a condition the user did not ask for, say so plainly.`;

/** General counting rules (data-specific ones come from engine.dataRules()). */
const COUNTING_RULES = [
  'Domain status is the CURRENT status: a domain terminated and later re-opened is no longer counted as Terminated.',
  'Counts are computed live from the database at question time; a dashboard may cache or filter by date, department or person.',
  'Tasks have no status of their own; "tasks with status X" means tasks with at least one domain in status X.',
];

const OUT_OF_SCOPE ='I can only answer questions about the task-management data: tasks, domains (websites), people, QA reviews, annotations and the activity log. Try asking about one of those.';

/** Plans that ran and returned rows are kept; a plan identical to the last one means the model stands by it. */
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const isEmpty = (r: SpecResult): boolean => (r.mode === 'count' && r.count === 0) || (r.mode === 'list' && r.total === 0) || (r.mode === 'group' && r.total === 0);

export function buildGraph(deps: GraphDeps) {
  const extractor = new Extractor(deps.engine);
  deps.engine.onClear(() => extractor.clear());
  const examples = new ExampleStore();
  const understander = new Understander(deps.engine, examples);
  const compiler = new SpecCompiler(deps.engine, deps.db);

  const extractOf = (q: string): Promise<Extracted | undefined> =>
    timed('extraction', () => extractor.extract(q)).catch(() => undefined); // hints only: never fail the question because of them

  /** Values/people/codes/dates in the raw message (deterministic, no model). Also tells rewrite() if it's standalone. */
  const extract = async (s: S) => {
    // A first message is never rewritten: embed it now, in parallel with extraction. The planner's example search
    // (and vector retrieval) then find the vector in the cache.
    if (!s.history.length) void embedQuery(s.cfg, s.question).catch(() => undefined);
    return { extracted: await extractOf(s.question) };
  };

  const rewrite = async (s: S, config?: RunnableConfig) => {
    if (!s.history.length || !needsRewrite(s.question, s.extracted)) return { standalone: s.question };
    onStatus(config, 'understanding your follow-up…');
    const convo = s.history.slice(-6).map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${truncate(t.content, 500)}`).join('\n');
    const out = await chatInvoke('rewrite', s.cfg, [
      new SystemMessage('Rewrite the latest user message as ONE standalone question that makes sense without the conversation, resolving pronouns and omitted details (names, project codes, statuses, time ranges) from the conversation. If it is already standalone, return it unchanged. Output only the question, nothing else.'),
      new HumanMessage(`Conversation:\n${convo}\n\nLatest message: ${s.question}`),
    ], { temperature: 0, numPredict: 128 }, config?.signal);
    const t = out.trim().replace(/^["'`]+|["'`]+$/g, '');
    const standalone = t.length > 0 && t.length < 400 ? t : s.question;
    if (standalone === s.question) return { standalone };
    return { standalone, extracted: await extractOf(standalone) }; // values of the resolved question
  };

  const understand = async (s: S, config?: RunnableConfig) => {
    onStatus(config, s.attempts === 0 ? 'understanding the question…' : 'correcting the query…');
    const q = s.standalone || s.question;
    if (s.cfg.routerMode === 'rag') return { plan: { kind: 'text_lookup' } as Plan, attempts: s.attempts + 1, retry: false };
    try {
      const u = await understander.understand(s.cfg, { question: q, extracted: s.extracted, feedback: s.feedback, signal: config?.signal });
      let plan = u.plan;
      if (s.cfg.routerMode === 'tools' && plan.kind === 'text_lookup') plan = { ...plan, kind: 'clarify', clarification: 'Which numbers or records do you want from the data?' };
      return { plan, attempts: s.attempts + 1, retry: false };
    } catch (e) {
      // The model returns no text at all: another round would fail the same way (and cost the same time).
      if (e instanceof EmptyReplyError) return { plan: undefined, attempts: s.attempts + 1, retry: false, toolRuns: [{ tool: 'understand', args: '', error: e.message }] };
      if (!(e instanceof PlanError)) throw e;
      return {
        plan: undefined, attempts: s.attempts + 1, retry: true,
        feedback: [...s.feedback, { plan: e.plan, problem: e.message }],
        toolRuns: [{ tool: 'understand', args: e.plan, error: e.message }],
      };
    }
  };

  const afterUnderstand = (s: S): 'query' | 'capability' | 'retrieve' | 'respond' | 'understand' => {
    if (s.retry) return s.attempts < s.cfg.maxToolIterations ? 'understand' : 'respond';
    switch (s.plan?.kind) {
      case 'query': return 'query';
      case 'person': case 'hierarchy': case 'kpi': return 'capability';
      case 'text_lookup': return 'retrieve';
      default: return 'respond'; // clarify / out_of_scope / no plan
    }
  };

  const query = async (s: S, config?: RunnableConfig) => {
    const spec0 = s.plan?.spec;
    if (!spec0) return { retry: true, feedback: [...s.feedback, { plan: s.plan, problem: 'kind "query" needs a spec.' }] };
    onStatus(config, 'running the query…');
    const { spec, notes } = await timed('verification', () => verifySpec(spec0, s.extracted, deps.engine)).catch(() => ({ spec: spec0, notes: [] as string[] }));
    const extra = notes.length ? { notes } : {};
    try {
      const result = await timed('mongoQuery', () => compiler.run(spec));
      const run: ToolRun = { tool: 'query', args: spec, output: result as unknown as Record<string, unknown>, ...extra };
      // A filtered query with no results may mean a wrong value/field: let the model look once more.
      const previous = s.feedback[s.feedback.length - 1]?.plan;
      if (isEmpty(result) && (spec.filters.length || spec.segments.length) && s.attempts < s.cfg.maxToolIterations && !same(previous, spec0)) {
        return {
          result, toolRuns: [run], retry: true,
          feedback: [...s.feedback, { plan: spec0, problem: `The query ran but matched nothing (${result.interpretation}). If a value, field, link or entity is wrong, fix it. If zero is the correct answer, return exactly the same plan.` }],
        };
      }
      return { result, toolRuns: [run], retry: false };
    } catch (e) {
      if (!(e instanceof ToolInputError)) throw e;
      const run: ToolRun = { tool: 'query', args: spec, error: e.message, ...extra, ...(e.suggest ? { suggest: e.suggest } : {}) };
      if (e instanceof ClarifyError) return { toolRuns: [run], clarify: { question: e.question, options: e.options }, retry: false };
      return { toolRuns: [run], retry: true, feedback: [...s.feedback, { plan: spec0, problem: e.message }] };
    }
  };

  const afterQuery = (s: S): 'understand' | 'respond' =>
    s.retry && !s.clarify && s.attempts < s.cfg.maxToolIterations ? 'understand' : 'respond';

  /** person / hierarchy / kpi: shapes a flat query can't express (multi-role overview, reporting chain, targets). */
  const capability = async (s: S, config?: RunnableConfig) => {
    const plan = s.plan as Plan;
    const tool = plan.kind === 'person' ? 'person_overview' : plan.kind === 'hierarchy' ? 'team_hierarchy' : 'kpi_target_progress';
    onStatus(config, `running ${tool}…`);
    const raw = plan.kind === 'kpi' ? (plan.month ? { month: plan.month } : {}) : { person: plan.person ?? '' };
    const { args, notes } = await timed('verification', () => groundArgs(tool, raw, s.extracted, deps.engine)).catch(() => ({ args: raw as Record<string, unknown>, notes: [] as string[] }));
    const extra = notes.length ? { notes } : {};
    try {
      const output = await timed('mongoQuery', () => (TOOL_BY_NAME.get(tool) as NonNullable<ReturnType<typeof TOOL_BY_NAME.get>>).execute(args, { engine: deps.engine, db: deps.db }));
      return { toolRuns: [{ tool, args, output, ...extra }] };
    } catch (e) {
      if (!(e instanceof ToolInputError)) throw e;
      return { toolRuns: [{ tool, args, error: e.message, ...extra }], ...(e instanceof ClarifyError ? { clarify: { question: e.question, options: e.options } } : {}) };
    }
  };

  const retrieve = async (s: S, config?: RunnableConfig) => {
    onStatus(config, 'searching records…');
    return timed('retrieval', async () => {
      const q = await embedQuery(s.cfg, s.standalone || s.question); // usually already cached by the planner's example search
      return { hits: search(deps.getDocs(), q, s.cfg.retrievalTopK, s.cfg.minScore) };
    });
  };

  /**
   * "Why is that 220? The dashboard shows 219." The earlier answers carry their "Interpreted as" line (the exact
   * conditions used); together with the business definitions and the data-integrity rules the model explains how the
   * number was produced and what can make another screen differ. It must not invent new numbers.
   */
  const explain = async (s: S, config: RunnableConfig | undefined, emit: ((t: string) => void) | undefined) => {
    if (!s.history.some((t) => t.role === 'assistant')) {
      const out = 'There is no earlier answer in this conversation to explain yet. Ask the question and I will show exactly how it is counted (the "Interpreted as" line).';
      emit?.(out);
      return { answer: out };
    }
    const convo = s.history.slice(-6).map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${truncate(t.content, t.role === 'assistant' ? 1500 : 400)}`).join('\n');
    const rules = await deps.engine.dataRules().catch(() => [] as string[]);
    onStatus(config, 'explaining the earlier answer…');
    let out = await chatStream('answer', s.cfg, [
      new SystemMessage(EXPLAIN_PROMPT),
      new HumanMessage(`CONVERSATION:\n${convo}\n\nHOW NUMBERS ARE COUNTED:\n${describeDefinitions(ENTITY_NAMES)}\n${[...rules, ...COUNTING_RULES].map((r) => `- ${r}`).join('\n')}\n\nUSER NOW SAYS: ${s.question}`),
    ], { temperature: Math.min(s.cfg.temperature, 0.1) }, emit, config?.signal);
    if (out.trim() === '' && !config?.signal?.aborted) { out = 'I could not explain that earlier answer. Its "Interpreted as" line lists the exact conditions that were counted.'; emit?.(out); }
    return { answer: out };
  };

  const respond = async (s: S, config?: RunnableConfig) => {
    const emit = onToken(config);
    const done = (out: string) => { emit?.(out); return { answer: out }; };
    const kind = s.plan?.kind;

    if (s.clarify) return done(clarifyMessage(s.clarify));
    if (kind === 'clarify' && s.plan?.clarification) return done(s.plan.options?.length ? clarifyMessage({ question: s.plan.clarification, options: s.plan.options }) : s.plan.clarification);
    if (kind === 'out_of_scope') return done(OUT_OF_SCOPE);
    if (kind === 'explain') return explain(s, config, emit);

    const good = s.toolRuns.filter((r) => r.output);
    if (kind !== 'text_lookup' && !good.length) return done(cannotQueryMessage(s.toolRuns));

    // Exact results: deterministic rendering (or model phrasing when answerMode = llm).
    if (kind !== 'text_lookup' && s.cfg.answerMode === 'template') {
      const last = good[good.length - 1] as ToolRun;
      return done(last.tool === 'query' ? formatSpecResult(last.output as unknown as SpecResult, last.notes ?? []) : formatToolRuns([last]));
    }

    const parts: string[] = [];
    if (good.length) parts.push('RESULTS (exact, from the database):\n' + good.map((r) => JSON.stringify(r.output)).join('\n'));
    if (s.hits.length) {
      let used = 0;
      const ctx: string[] = [];
      for (const h of s.hits) {
        if (used + h.doc.text.length > s.cfg.maxContextChars) break;
        ctx.push(`--- ${h.doc.title} (${h.doc.type}, relevance ${h.score.toFixed(2)})\n${h.doc.text}`);
        used += h.doc.text.length;
      }
      parts.push('CONTEXT (retrieved records; they are a sample, not complete totals):\n' + ctx.join('\n'));
    }
    if (!parts.length) parts.push('CONTEXT: (nothing relevant was found)');
    const recent = s.history.slice(-4).map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${truncate(t.content, 300)}`).join('\n');
    onStatus(config, 'writing the answer…');
    let out = await chatStream('answer', s.cfg, [
      new SystemMessage(s.cfg.systemPrompt ?? DEFAULT_ANSWER_PROMPT),
      new HumanMessage(`${recent ? `PREVIOUS CONVERSATION (for reference only):\n${recent}\n\n` : ''}${parts.join('\n\n')}\n\nQUESTION: ${s.standalone || s.question}`),
    ], good.length ? { temperature: Math.min(s.cfg.temperature, 0.1) } : {}, emit, config?.signal);
    if (out.trim() === '' && !config?.signal?.aborted) { out = "I couldn't find an answer to that in the data."; emit?.(out); }
    return { answer: out };
  };

  return new StateGraph(State)
    .addNode('rewrite', rewrite)
    .addNode('extract', extract)
    .addNode('understand', understand)
    .addNode('query', query)
    .addNode('capability', capability)
    .addNode('retrieve', retrieve)
    .addNode('respond', respond)
    .addEdge(START, 'extract')
    .addEdge('extract', 'rewrite')
    .addEdge('rewrite', 'understand')
    .addConditionalEdges('understand', afterUnderstand, ['query', 'capability', 'retrieve', 'respond', 'understand'])
    .addConditionalEdges('query', afterQuery, ['understand', 'respond'])
    .addEdge('capability', 'respond')
    .addEdge('retrieve', 'respond')
    .addEdge('respond', END)
    .compile();
}

export interface AskResult {
  answer: string;
  standalone: string;
  route: Route;
  toolRuns: ToolRun[];
  hits: SearchHit[];
  clarify?: Clarification | undefined;
  plan?: Plan | undefined;
  /** Per-step timings, model/embedding/DB call counts and token speeds for this question. */
  perf?: PerfReport | undefined;
}

/** Every question, the plan, the calls made and the result go to data/query-log.jsonl: wrong answers become test cases. */
export const QUERY_LOG = resolve(process.cwd(), 'data', 'query-log.jsonl');
function logQuestion(entry: Record<string, unknown>): void {
  appendFile(QUERY_LOG, JSON.stringify(entry) + '\n', 'utf8').catch(() => { /* logging must never break a reply */ });
}

/** Runs one question through the graph using the CURRENT config (read fresh from disk). */
export async function ask(
  graph: ReturnType<typeof buildGraph>,
  question: string,
  hooks: { onToken?: (t: string) => void; onStatus?: (m: string) => void } = {},
  history: Turn[] = [],
  signal?: AbortSignal,
): Promise<AskResult> {
  const cfg = loadConfig();
  const metrics = new Metrics(cfg.chatModel);
  const out = await withMetrics(metrics, () => graph.invoke(
    { question, cfg, history },
    { configurable: { ...hooks }, recursionLimit: 30, ...(signal ? { signal } : {}) },
  ));
  const perf = metrics.report();
  const route: Route = out.plan?.kind === 'text_lookup' ? 'rag' : 'analytics';
  if (cfg.logQueries && !process.env['NO_QUERY_LOG']) {
    logQuestion({
      at: new Date().toISOString(), seconds: Math.round(perf.totalMs / 100) / 10, model: cfg.chatModel,
      question, standalone: out.standalone !== question ? out.standalone : undefined, plan: out.plan, attempts: out.attempts,
      extracted: out.extracted ? { mentions: out.extracted.mentions.map((m) => `${m.entity}.${m.field}=${m.text}`), people: out.extracted.people.map((p) => p.text), codes: out.extracted.codes, date: out.extracted.date } : undefined,
      tools: out.toolRuns.map((r) => ({ tool: r.tool, args: r.args, notes: r.notes, error: r.error, output: r.output ? JSON.stringify(r.output).slice(0, 1500) : undefined })),
      records: out.hits.map((h) => h.doc.title), clarify: out.clarify, answer: out.answer.slice(0, 2000), perf,
    });
  }
  return { answer: out.answer, standalone: out.standalone, route, toolRuns: out.toolRuns, hits: out.hits, clarify: out.clarify, plan: out.plan, perf };
}
