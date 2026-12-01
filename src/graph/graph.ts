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
import { CATALOG, type EntityDef } from '../analytics/catalog.js';
import { ClarifyError, ToolInputError, type QueryEngine } from '../analytics/engine.js';
import { Extractor, type Extracted } from '../analytics/extract.js';
import { buildEnvelope, digest, envelopeMarkdown, type Envelope } from '../answer/envelope.js';
import { narrate, worthNarrating } from '../answer/narrate.js';
import { loadConfig } from '../config/loader.js';
import type { ModelConfig } from '../config/schema.js';
import { search, type SearchHit } from '../index/store.js';
import { chatStream, embedQuery } from '../llm/ollama.js';
import { Metrics, timed, withMetrics, type PerfReport } from '../perf/metrics.js';
import { QueryExecutor, type Prepared, type QueryRun } from '../query/execute.js';
import { ExampleStore } from '../semantic/examples.js';
import { SEGMENTS } from '../semantic/model.js';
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
const COVERAGE = 'Recognised in the question but not used:';
const EMPTY = 'The query ran but matched nothing';

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const loose = (s: string): string => s.toLowerCase().replace(/[^a-z0-9&]/g, '');
const planKey = (cfg: ModelConfig, q: string): string => `${cfg.chatModel}|${q.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[?.!]+$/, '')}`;

/** The previous answer, for the planner: what was asked, the queries and a digest of the results. */
function previousContext(history: Turn[]): string | undefined {
  const last = [...history].reverse().find((t) => t.role === 'assistant');
  if (!last) return undefined;
  const idx = history.lastIndexOf(last);
  const asked = history.slice(0, idx).reverse().find((t) => t.role === 'user')?.content;
  const parts = [asked ? `User asked: ${truncate(asked, 300)}` : ''];
  if (last.meta) {
    parts.push(`Queries: ${truncate(JSON.stringify(last.meta.queries), 1800)}`, `Results: ${truncate(last.meta.digest, 900)}`);
  } else parts.push(`Answer: ${truncate(last.content, 700)}`);
  return parts.filter(Boolean).join('\n');
}

/** Hints from the extractor that the plan neither used nor explained in termsNotUsed (one repair round). */
function uncovered(plan: Plan, prepared: Prepared[], ex: Extracted | undefined): string[] {
  if (!ex) return [];
  const json = JSON.stringify(plan.queries);
  const explained = (term: string): boolean => plan.termsNotUsed.some((t) => loose(t.term).includes(loose(term)) || loose(term).includes(loose(t.term)));
  const segFields = new Set(prepared.flatMap((p) => p.ctx.segments.flatMap((s) => SEGMENTS[s]?.fields ?? [])));
  const missing: string[] = [];
  for (const m of ex.mentions) {
    const path = (CATALOG[m.entity] as EntityDef).fields[m.field]?.path ?? m.field;
    if (!json.includes(`"${path}"`) && !json.includes(`$${path}`) && !segFields.has(m.field) && !explained(m.text)) missing.push(`"${m.text}" (a value of ${path})`);
  }
  const people = prepared.flatMap((p) => p.ctx.people.map(loose));
  for (const p of ex.people) if (!people.some((x) => x.includes(loose(p.text)) || loose(p.text).includes(x)) && !explained(p.text)) missing.push(`"${p.text}" (a person: use {"$user": "${p.text}"})`);
  const codes = prepared.flatMap((p) => p.ctx.codes);
  for (const c of ex.codes) if (!codes.includes(c) && !json.includes(c) && !explained(c)) missing.push(`${c} (a project code: use {"$task": "${c}"})`);
  if (ex.date && !explained(ex.date.text)) {
    const from = new Date(`${ex.date.from}T00:00:00Z`).getTime(); const to = new Date(`${ex.date.toExclusive}T00:00:00Z`).getTime();
    const periods = prepared.flatMap((p) => p.ctx.periods);
    if (!periods.some((p) => p.start.getTime() === from && p.end.getTime() === to)) {
      const last = new Date(to - 86_400_000).toISOString().slice(0, 10);
      missing.push(`"${ex.date.text}" (use {"$inPeriod": ["${ex.date.from}","${last}"]} on the right date field)`);
    }
  }
  return missing;
}

const isEmptyRun = (r: QueryRun): boolean => !r.countName && (r.rows?.length ?? 0) === 0;
const hasConditions = (r: QueryRun): boolean => r.pipeline.some((s) => '$match' in s && Object.keys(s['$match'] as object).length > 0);
const toToolRun = (r: QueryRun): ToolRun => ({
  tool: 'query', args: { purpose: r.purpose, collection: r.collection, pipeline: r.pipeline },
  ...(r.error ? { error: r.error } : { output: { rows: r.rows ?? [], truncated: r.truncated ?? false } }),
  ...(r.notes.length ? { notes: r.notes } : {}),
});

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
        question: s.question, extracted: s.extracted, previous: previousContext(s.history), feedback: s.feedback, signal: config?.signal,
      });
      let p = u.plan;
      if (s.cfg.routerMode === 'tools' && p.route === 'rag') p = { ...p, route: 'clarify', clarification: 'Which numbers or records do you want from the data?' };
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
    if (s.plan?.route === 'data') return 'execute';
    if (s.plan?.route === 'rag') return 'retrieve';
    return 'respond';
  };

  const execute = async (s: S, config?: RunnableConfig) => {
    const p = s.plan as Plan;
    const canRetry = s.attempts < s.cfg.maxToolIterations;
    const fail = (problem: string, extra: Partial<S> = {}) => ({ retry: canRetry, feedback: [...s.feedback, { plan: p, problem }], toolRuns: [{ tool: 'query', args: p.queries, error: problem }], ...extra });
    onStatus(config, 'running the query…');
    const now = new Date();
    let prepared: Prepared[];
    try {
      prepared = await timed('verification', () => Promise.all(p.queries.map((q) => executor.prepare(q, now))));
    } catch (e) {
      if (e instanceof ClarifyError) return { clarify: { question: e.question, options: e.options }, retry: false, toolRuns: [{ tool: 'query', args: p.queries, error: e.message }] };
      if (e instanceof ToolInputError) return fail(e.message);
      throw e;
    }
    // Every recognised value is used or explained (no silent drops, no forced filters).
    const missing = uncovered(p, prepared, s.extracted);
    if (missing.length && canRetry && !s.feedback.some((f) => f.problem.startsWith(COVERAGE))) {
      return fail(`${COVERAGE} ${missing.join('; ')}. Use each one in the query, or list it in termsNotUsed with the reason.`);
    }
    let runs: QueryRun[];
    try {
      runs = await timed('mongoQuery', () => Promise.all(prepared.map((x) => executor.run(x))));
    } catch (e) {
      // Pipeline syntax the server rejects: the message is precise enough for the model to fix it.
      if (e instanceof Error && /^Mongo/.test(e.name)) return fail(`MongoDB rejected the pipeline: ${e.message}`);
      throw e;
    }
    // A filtered query with no rows may use a wrong value/field: one more look (the same plan again = zero is right).
    const previous = s.feedback[s.feedback.length - 1]?.plan;
    const empty = runs.find((r) => isEmptyRun(r) && hasConditions(r));
    if (empty && canRetry && !same(previous, p) && !s.feedback.some((f) => f.problem.startsWith(EMPTY))) {
      return { ...fail(`${EMPTY} (${empty.purpose}). If a value, field or date is wrong, fix it. If nothing matching is the correct answer, return exactly the same plan.`), runs };
    }
    if (!s.history.length) {
      if (planCache.size > 500) planCache.delete(planCache.keys().next().value as string);
      planCache.set(planKey(s.cfg, s.question), p);
    }
    return { runs, retry: false, toolRuns: runs.map(toToolRun) };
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

    if (route === 'data' || !route) {
      const runs = s.runs.filter((r) => !r.error);
      if (!s.plan || !runs.length) return done(cannotQueryMessage(s.toolRuns));
      const env = buildEnvelope(runs, s.plan);
      const md = envelopeMarkdown(env);
      const meta: TurnMeta = { queries: env.queries, digest: digest(runs, 900) };
      const onEnvelope = hook<Envelope>(config, 'onEnvelope');
      if (onEnvelope) onEnvelope(env); else emit?.(md); // data first: rendered before any summary
      let summary = '';
      if (s.cfg.answerMode !== 'template' && worthNarrating(runs) && !config?.signal?.aborted) {
        onStatus(config, 'summarising…');
        let first = true;
        summary = await narrate(s.cfg, s.question, runs, (t) => { emit?.(first && !onEnvelope ? `\n\n${t}` : t); first = false; }, config?.signal, s.cfg.answerMode === 'llm')
          .catch(() => ''); // a failed summary never hides the data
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
    ], {}, emit, config?.signal);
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
      extracted: out.extracted ? { mentions: out.extracted.mentions.map((m) => `${m.entity}.${m.field}=${m.text}`), people: out.extracted.people.map((p) => p.text), codes: out.extracted.codes, date: out.extracted.date } : undefined,
      tools: out.toolRuns.map((r) => ({ tool: r.tool, args: r.args, notes: r.notes, error: r.error, output: r.output ? JSON.stringify(r.output).slice(0, 1500) : undefined })),
      records: out.hits.map((h) => h.doc.title), clarify: out.clarify, answer: out.answer.slice(0, 2000), perf,
    });
  }
  return { answer: out.answer, standalone, route, toolRuns: out.toolRuns, hits: out.hits, clarify: out.clarify, plan: out.plan, envelope: out.envelope, meta: out.meta, perf, attempts: out.attempts, problems: out.feedback.map((f) => f.problem) };
}
