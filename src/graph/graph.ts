/**
 * Question flow (no keyword routing — the model plans every question):
 *
 *   extract (values in the question, deterministic hints)
 *     -> plan (ONE model call: route + MongoDB pipelines; follow-ups resolved from the previous answer)
 *     -> data:  execute (validate -> expand macros -> secure -> run, parallel)
 *               [invalid / Mongo error / unexplained hint / suspicious empty result -> plan again with the problem]
 *               -> envelope (typed blocks from the results, no model) -> narrate (short guarded summary, optional)
 *     -> rag:   vector search -> model answers from the records (streamed)
 *     -> clarify / out_of_scope
 *
 * Model calls: 1 for a data question with a single-number answer, +1 short summary for tables / several queries,
 * +1 per self-correction round; 0 for a repeated question (plan cache); RAG: plan + answer.
 */
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import type { Db } from 'mongodb';
import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ClarifyError, ToolInputError, type QueryEngine } from '../analytics/engine.js';
import { Extractor, type Extracted } from '../analytics/extract.js';
import { buildEnvelope, digest, envelopeMarkdown, type Envelope } from '../answer/envelope.js';
import { narrate, shouldNarrateWithLlm, templateSummary, worthNarrating } from '../answer/narrate.js';
import { loadConfig } from '../config/loader.js';
import type { ModelConfig } from '../config/schema.js';
import { search, type SearchHit } from '../index/store.js';
import { chatStream, embedQuery } from '../llm/ollama.js';
import { Metrics, timed, withMetrics, type PerfReport } from '../perf/metrics.js';
import { QueryExecutor, type QueryRun } from '../query/execute.js';
import { ExampleStore } from '../semantic/examples.js';
import { glossary } from '../semantic/glossary.js';
import { groundingProblem, missedTermProblem, showBothCounts } from '../semantic/plan-checks.js';
import { recordQueries } from '../semantic/record.js';
import type { Plan } from '../semantic/spec.js';
import { PlanError, Understander } from '../semantic/understand.js';
import type { StoredDoc } from '../types.js';
import { truncate } from '../util.js';
import { cannotQueryMessage, clarifyMessage } from './format.js';
import { DEFAULT_ANSWER_PROMPT } from './prompts.js';

export type Route = 'rag' | 'analytics';

export interface ToolRun {
  tool: string;
  args: unknown;
  output?: Record<string, unknown>;
  error?: string;
  notes?: string[];
  suggest?: { term: string; options: string[] };
}

export interface Clarification { question: string; options: string[] }

export interface GraphDeps {
  db: Db;
  engine: QueryEngine;
  getDocs: () => readonly StoredDoc[];
}

/** What an answer was built from: given back to the planner for follow-ups and "why" questions. */
export interface TurnMeta { queries: Envelope['queries']; digest: string }
export interface Turn { role: 'user' | 'assistant'; content: string; meta?: TurnMeta | undefined }

const State = Annotation.Root({
  question: Annotation<string>(),
  history: Annotation<Turn[]>({ reducer: (_a, b) => b, default: () => [] }),
  cfg: Annotation<ModelConfig>(),
  extracted: Annotation<Extracted | undefined>({ reducer: (_a, b) => b, default: () => undefined }),
  plan: Annotation<Plan | undefined>({ reducer: (_a, b) => b, default: () => undefined }),
  /** The plan came from the plan cache (no model call). */
  cachedPlan: Annotation<boolean>({ reducer: (_a, b) => b, default: () => false }),
  feedback: Annotation<{ plan: unknown; problem: string }[]>({ reducer: (_a, b) => b, default: () => [] }),
  attempts: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  retry: Annotation<boolean>({ reducer: (_a, b) => b, default: () => false }),
  runs: Annotation<QueryRun[]>({ reducer: (_a, b) => b, default: () => [] }),
  toolRuns: Annotation<ToolRun[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  hits: Annotation<SearchHit[]>({ reducer: (_a, b) => b, default: () => [] }),
  clarify: Annotation<Clarification | undefined>({ reducer: (_a, b) => b, default: () => undefined }),
  envelope: Annotation<Envelope | undefined>({ reducer: (_a, b) => b, default: () => undefined }),
  meta: Annotation<TurnMeta | undefined>({ reducer: (_a, b) => b, default: () => undefined }),
  answer: Annotation<string>({ reducer: (_a, b) => b, default: () => '' }),
});
type S = typeof State.State;

const hook = <T>(config: RunnableConfig | undefined, name: string): ((x: T) => void) | undefined => {
  const cb = config?.configurable?.[name];
  return typeof cb === 'function' ? (cb as (x: T) => void) : undefined;
};
const onStatus = (config: RunnableConfig | undefined, msg: string): void => hook<string>(config, 'onStatus')?.(msg);

const OUT_OF_SCOPE = 'I can only answer questions about the task-management data: tasks, domains (websites), people, QA reviews, annotations, KPI targets and the activity log. Try asking about one of those.';
const EMPTY = 'The query ran but matched nothing';

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const planKey = (cfg: ModelConfig, q: string): string => `${cfg.chatModel}|${q.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[?.!]+$/, '')}`;

/**
 * The previous answer, for the planner: what was asked, the queries and a digest of the results, plus a one-line
 * memory of the questions before it ("and the one before that"). `short` is the compact form used when the prompt
 * has to shrink to fit the context window (like hosted chats summarising older turns): no earlier questions,
 * shorter queries and results.
 */
export function previousContext(history: Turn[], short = false): string | undefined {
  const last = [...history].reverse().find((t) => t.role === 'assistant');
  if (!last) return undefined;
  const idx = history.lastIndexOf(last);
  const userTurns = history.slice(0, idx).filter((t) => t.role === 'user');
  const asked = userTurns.at(-1)?.content;
  const earlier = userTurns.slice(0, -1).slice(-4).map((t) => `"${truncate(t.content, 90)}"`);
  const parts = [
    !short && earlier.length ? `Earlier questions in this chat (oldest first): ${earlier.join('; ')}` : '',
    asked ? `User asked: ${truncate(asked, short ? 150 : 300)}` : '',
  ];
  if (last.meta) {
    parts.push(`Queries: ${truncate(JSON.stringify(last.meta.queries), short ? 600 : 1800)}`, `Results: ${truncate(last.meta.digest, short ? 300 : 900)}`);
  } else parts.push(`Answer: ${truncate(last.content, short ? 250 : 700)}`);
  return parts.filter(Boolean).join('\n');
}

const isZeroResult = (r: QueryRun): boolean => {
  const rows = r.rows ?? [];
  if (rows.length === 0) return true;
  return Boolean(r.countName && rows.length === 1 && Number(rows[0]?.[r.countName]) === 0);
};
const hasConditions = (r: QueryRun): boolean => r.pipeline.some((s) => '$match' in s && Object.keys(s['$match'] as object).length > 0);
const hasRegexOrNarrowMatch = (v: unknown): boolean => {
  if (Array.isArray(v)) return v.some(hasRegexOrNarrowMatch);
  if (typeof v !== 'object' || v === null) return false;
  return Object.entries(v).some(([k, val]) =>
    k === '$regex' || k === '$in' || (k === 'status' && typeof val === 'string') || hasRegexOrNarrowMatch(val));
};
const isSuspiciousEmpty = (r: QueryRun, plan: Plan): boolean =>
  isZeroResult(r) &&
  hasConditions(r) &&
  (r.notes.some((n) => n.includes('(fuzzy)')) || hasRegexOrNarrowMatch(r.pipeline) || (plan.termsNotUsed?.length ?? 0) > 0);
const toToolRun = (r: QueryRun): ToolRun => ({
  tool: 'query', args: { purpose: r.purpose, collection: r.collection, pipeline: r.pipeline },
  ...(r.error ? { error: r.error } : { output: { rows: r.rows ?? [], truncated: r.truncated ?? false } }),
  ...(r.notes.length ? { notes: r.notes } : {}),
});

/** Route "record": the named things (from the plan, else from what was recognised in the question) -> card queries. */
async function toRecordPlan(p: Plan, extracted: Extracted | undefined, deps: GraphDeps): Promise<Plan> {
  const fromQuestion: NonNullable<Plan['entities']> = [
    ...(extracted?.codes ?? []).map((key) => ({ kind: 'task' as const, key })),
    ...(extracted?.sites ?? []).flatMap((x) => x.names.slice(0, 1).map((key) => ({ kind: 'domain' as const, key }))),
    ...(extracted?.people ?? []).filter((x) => x.names.length === 1).map((x) => ({ kind: 'user' as const, key: x.names[0] as string })),
  ];
  const entities = p.entities?.length ? p.entities : fromQuestion;
  try {
    return { ...p, entities, queries: await recordQueries(entities, deps.engine) };
  } catch (e) {
    return { ...p, route: 'clarify', clarification: `${e instanceof Error ? e.message : String(e)} Which task (project code), website or person do you mean?` };
  }
}

export function buildGraph(deps: GraphDeps) {
  const extractor = new Extractor(deps.engine);
  const examples = new ExampleStore();
  const understander = new Understander(deps.engine, examples);
  const executor = new QueryExecutor(deps.engine, deps.db);
  /** Validated plans of standalone questions that ran fine: a repeated question skips the model entirely. */
  const planCache = new Map<string, Plan>();
  deps.engine.onClear(() => { extractor.clear(); planCache.clear(); });

  const extract = async (s: S) => {
    // Embed the question now, in parallel with extraction: the planner's example search finds it in the cache.
    void embedQuery(s.cfg, s.question).catch(() => undefined);
    const extracted = await timed('extraction', () => extractor.extract(s.question)).catch(() => undefined); // hints only
    return { extracted };
  };

  const plan = async (s: S, config?: RunnableConfig) => {
    if (s.cfg.routerMode === 'rag') return { plan: { route: 'rag', queries: [], termsNotUsed: [] } as Plan, attempts: s.attempts + 1, retry: false };
    const key = planKey(s.cfg, s.question);
    if (!s.history.length && !s.feedback.length && planCache.has(key)) {
      return { plan: planCache.get(key), cachedPlan: true, attempts: s.attempts + 1, retry: false };
    }
    onStatus(config, s.attempts === 0 ? 'understanding the question…' : 'correcting the query…');
    try {
      const u = await understander.understand(s.cfg, {
        question: s.question, extracted: s.extracted, previous: previousContext(s.history), previousShort: previousContext(s.history, true),
        feedback: s.feedback, signal: config?.signal,
      });
      let p = u.plan;
      // "rag" with named things is a question about those records: the record card has their stored fields.
      if (p.route === 'rag' && p.entities?.length) p = { ...p, route: 'record' };
      if (s.cfg.routerMode === 'tools' && p.route === 'rag') p = { ...p, route: 'clarify', clarification: 'Which numbers or records do you want from the data?' };
      // Mistakes the model makes that a plain check catches (see plan-checks.ts); sent back as a correction.
      const problem = groundingProblem(p, s.question, previousContext(s.history) ?? '')
        ?? (s.feedback.some((f) => f.problem.includes('defined term')) ? undefined : missedTermProblem(glossary, p, s.question));
      if (problem) throw new PlanError(problem, p);
      p = showBothCounts(p, s.question);
      if (p.route === 'record') p = await toRecordPlan(p, s.extracted, deps);
      return { plan: p, cachedPlan: false, attempts: s.attempts + 1, retry: false };
    } catch (e) {
      if (!(e instanceof PlanError)) throw e;
      return {
        plan: undefined, attempts: s.attempts + 1, retry: true,
        feedback: [...s.feedback, { plan: e.plan, problem: e.message }],
        toolRuns: [{ tool: 'plan', args: e.plan, error: e.message }],
      };
    }
  };

  const afterPlan = (s: S): 'execute' | 'retrieve' | 'respond' | 'planner' => {
    if (s.retry) return s.attempts < s.cfg.maxToolIterations ? 'planner' : 'respond';
    if (s.plan?.route === 'data' || s.plan?.route === 'record') return 'execute';
    if (s.plan?.route === 'rag') return 'retrieve';
    return 'respond';
  };

  const execute = async (s: S, config?: RunnableConfig) => {
    const p = s.plan as Plan;
    const canRetry = s.attempts < s.cfg.maxToolIterations;
    const fail = (problem: string, extra: Partial<S> = {}) => ({ retry: canRetry, feedback: [...s.feedback, { plan: p, problem }], toolRuns: [{ tool: 'query', args: p.queries, error: problem }], ...extra });
    onStatus(config, 'running the query…');
    const now = new Date();
    const settled = await timed('verification', () => Promise.allSettled(p.queries.map((q) => executor.prepare(q, now))));
    const prepared = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    const failed = settled.flatMap((r, i) => (r.status === 'rejected' ? [{ i, e: r.reason as unknown }] : []));
    for (const { e } of failed) {
      if (e instanceof ClarifyError) return { clarify: { question: e.question, options: e.options }, retry: false, toolRuns: [{ tool: 'query', args: p.queries, error: e.message }] };
      if (!(e instanceof ToolInputError)) throw e;
    }
    const problems = failed.map(({ i, e }) => `${p.queries.length > 1 ? `Query ${i + 1} (${p.queries[i]?.purpose ?? ''}): ` : ''}${(e as Error).message}`);
    // Retry the plan while we can; once out of tries, answer with the valid queries rather than with nothing.
    if (failed.length && (canRetry || !prepared.length)) return fail(problems.join(' '));
    const dropped: ToolRun[] = failed.map(({ i }, k) => ({ tool: 'query', args: p.queries[i], error: `skipped: ${problems[k] ?? ''}` }));
    let runs: QueryRun[];
    try {
      runs = await timed('mongoQuery', () => Promise.all(prepared.map((x) => executor.run(x))));
    } catch (e) {
      // Pipeline syntax the server rejects: the message is precise enough for the model to fix it.
      if (e instanceof Error && /^Mongo/.test(e.name)) return fail(`MongoDB rejected the pipeline: ${e.message}`);
      throw e;
    }
    // A filtered query with no rows is only retried when an uncertain value, $regex, or unused term might explain it.
    const previous = s.feedback[s.feedback.length - 1]?.plan;
    const empty = runs.find((r) => isSuspiciousEmpty(r, p));
    if (empty && canRetry && !same(previous, p) && !s.feedback.some((f) => f.problem.startsWith(EMPTY))) {
      return { ...fail(`${EMPTY} (${empty.purpose}). If a value, status list, field or date is wrong or too narrow (e.g. guessing active statuses instead of $nin finished, or status: "delayed" instead of targetDate < $now), fix it. If nothing matching is the correct answer, return exactly the same plan.`), runs };
    }
    // Only plans that found something are reused without the model: an empty / zero answer may be a wrong plan
    // (the 2 Dec "delay" plan came back instantly every time it was asked).
    if (!s.history.length && !runs.some(isZeroResult)) {
      if (planCache.size > 500) planCache.delete(planCache.keys().next().value as string);
      planCache.set(planKey(s.cfg, s.question), p);
    }
    return { runs, retry: false, toolRuns: [...runs.map(toToolRun), ...dropped] };
  };

  const afterExecute = (s: S): 'planner' | 'respond' => (s.retry && !s.clarify && s.attempts < s.cfg.maxToolIterations ? 'planner' : 'respond');

  const retrieve = async (s: S, config?: RunnableConfig) => {
    onStatus(config, 'searching records…');
    return timed('retrieval', async () => {
      const q = await embedQuery(s.cfg, s.plan?.search || s.question);
      return { hits: search(deps.getDocs(), q, s.cfg.retrievalTopK, s.cfg.minScore) };
    });
  };

  const respond = async (s: S, config?: RunnableConfig) => {
    const emit = hook<string>(config, 'onToken');
    const done = (out: string) => { emit?.(out); return { answer: out }; };
    const route = s.plan?.route;

    if (s.clarify) return done(clarifyMessage(s.clarify));
    if (route === 'clarify') return done(s.plan?.options?.length ? clarifyMessage({ question: s.plan.clarification ?? 'Which one do you mean?', options: s.plan.options }) : s.plan?.clarification ?? 'Could you rephrase the question?');
    if (route === 'out_of_scope') return done(OUT_OF_SCOPE);

    if (route === 'data' || route === 'record' || !route) {
      const runs = s.runs.filter((r) => !r.error);
      if (!s.plan || !runs.length) return done(cannotQueryMessage(s.toolRuns));
      const env = buildEnvelope(runs, s.plan);
      for (const t of s.toolRuns) if (t.error?.startsWith('skipped: ')) env.notes.push(`Not answered (that part could not be turned into a valid query): ${t.error.slice(9)}`);
      const md = envelopeMarkdown(env);
      const meta: TurnMeta = { queries: env.queries, digest: digest(runs, 900) };
      const onEnvelope = hook<Envelope>(config, 'onEnvelope');
      if (onEnvelope) onEnvelope(env); else emit?.(md); // data first: rendered before any summary
      let summary = '';
      // A record card holds every field: the summary is what answers the specific question ("the region is …").
      const isRecord = route === 'record';
      if (s.cfg.answerMode !== 'template' && (isRecord || worthNarrating(runs)) && !config?.signal?.aborted) {
        if (isRecord || shouldNarrateWithLlm(runs, s.question, s.cfg.answerMode)) {
          onStatus(config, 'summarising…');
          let first = true;
          summary = await narrate(s.cfg, s.question, runs, (t) => { emit?.(first && !onEnvelope ? `\n\n${t}` : t); first = false; }, config?.signal, s.cfg.answerMode === 'llm')
            .catch(() => ''); // a failed summary never hides the data
        } else {
          summary = templateSummary(runs) ?? '';
          if (summary) emit?.(onEnvelope ? summary : `\n\n${summary}`);
        }
      }
      return { answer: summary ? `${md}\n\n${summary}` : md, envelope: env, meta };
    }

    // rag: answer from retrieved records.
    const parts: string[] = [];
    if (s.hits.length) {
      let used = 0;
      const ctx: string[] = [];
      for (const h of s.hits) {
        if (used + h.doc.text.length > s.cfg.maxContextChars) break;
        ctx.push(`--- ${h.doc.title} (${h.doc.type}, relevance ${h.score.toFixed(2)})\n${h.doc.text}`);
        used += h.doc.text.length;
      }
      parts.push('CONTEXT (retrieved records; they are a sample, not complete totals):\n' + ctx.join('\n'));
    } else parts.push('CONTEXT: (nothing relevant was found)');
    const recent = s.history.slice(-4).map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${truncate(t.content, 300)}`).join('\n');
    onStatus(config, 'writing the answer…');
    let out = await chatStream('answer', s.cfg, [
      new SystemMessage(s.cfg.systemPrompt ?? DEFAULT_ANSWER_PROMPT),
      new HumanMessage(`${recent ? `PREVIOUS CONVERSATION (for reference only):\n${recent}\n\n` : ''}${parts.join('\n\n')}\n\nQUESTION: ${s.plan?.search || s.question}`),
    ], { continuations: s.cfg.maxContinuations }, emit, config?.signal);
    if (out.trim() === '' && !config?.signal?.aborted) { out = "I couldn't find an answer to that in the records."; emit?.(out); }
    return { answer: out };
  };

  return new StateGraph(State)
    .addNode('extract', extract)
    .addNode('planner', plan)
    .addNode('execute', execute)
    .addNode('retrieve', retrieve)
    .addNode('respond', respond)
    .addEdge(START, 'extract')
    .addEdge('extract', 'planner')
    .addConditionalEdges('planner', afterPlan, ['execute', 'retrieve', 'respond', 'planner'])
    .addConditionalEdges('execute', afterExecute, ['planner', 'respond'])
    .addEdge('retrieve', 'respond')
    .addEdge('respond', END)
    .compile();
}

export interface AskResult {
  answer: string;
  /** The search text used for RAG (follow-ups resolved by the planner), else the question. */
  standalone: string;
  route: Route;
  toolRuns: ToolRun[];
  hits: SearchHit[];
  clarify?: Clarification | undefined;
  plan?: Plan | undefined;
  envelope?: Envelope | undefined;
  /** Store with the turn so follow-ups can build on this answer. */
  meta?: TurnMeta | undefined;
  perf?: PerfReport | undefined;
  /** Planner tries and the problems that made it retry (for the chat log). */
  attempts?: number | undefined;
  problems?: string[] | undefined;
}

/** Every question, the plan, the queries and the result go to data/query-log.jsonl: wrong answers become test cases. */
export const QUERY_LOG = resolve(process.cwd(), 'data', 'query-log.jsonl');
function logQuestion(entry: Record<string, unknown>): void {
  appendFile(QUERY_LOG, JSON.stringify(entry) + '\n', 'utf8').catch(() => { /* logging must never break a reply */ });
}

/** Runs one question through the graph using the CURRENT config (read fresh from disk). */
export async function ask(
  graph: ReturnType<typeof buildGraph>,
  question: string,
  hooks: { onToken?: (t: string) => void; onStatus?: (m: string) => void; onEnvelope?: (e: Envelope) => void } = {},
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
  const route: Route = out.plan?.route === 'rag' ? 'rag' : 'analytics';
  const standalone = out.plan?.search || question;
  if (cfg.logQueries && !process.env['NO_QUERY_LOG']) {
    logQuestion({
      at: new Date().toISOString(), seconds: Math.round(perf.totalMs / 100) / 10, model: cfg.chatModel,
      question, plan: out.plan, cachedPlan: out.cachedPlan || undefined, attempts: out.attempts,
      extracted: out.extracted ? { mentions: out.extracted.mentions.map((m) => `${m.collection}.${m.path}=${m.text}`), people: out.extracted.people.map((p) => p.text), codes: out.extracted.codes, sites: out.extracted.sites.map((s) => s.names.join(' | ')) } : undefined,
      tools: out.toolRuns.map((r) => ({ tool: r.tool, args: r.args, notes: r.notes, error: r.error, output: r.output ? JSON.stringify(r.output).slice(0, 1500) : undefined })),
      records: out.hits.map((h) => h.doc.title), clarify: out.clarify, answer: out.answer.slice(0, 2000), perf,
    });
  }
  return { answer: out.answer, standalone, route, toolRuns: out.toolRuns, hits: out.hits, clarify: out.clarify, plan: out.plan, envelope: out.envelope, meta: out.meta, perf, attempts: out.attempts, problems: out.feedback.map((f) => f.problem) };
}
