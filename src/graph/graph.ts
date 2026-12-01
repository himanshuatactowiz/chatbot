/**
 * Question flow (no keyword routing — the model decides what kind of question it is):
 *
 *   rewrite (follow-ups) -> extract (values in the question, as hints) -> understand (model writes a JSON plan)
 *     -> query:     verify (critic) -> compile + run -> [error / suspicious empty result -> understand again]
 *     -> person / hierarchy / kpi: dedicated capability
 *     -> text_lookup: vector search over the index -> model writes the answer from the records
 *     -> clarify / out_of_scope: ask the user / say what the bot covers
 *   -> respond
 */
import { HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import type { Db } from 'mongodb';
import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ClarifyError, ToolInputError, QueryEngine } from '../analytics/engine.js';
import { Extractor, type Extracted } from '../analytics/extract.js';
import { groundArgs } from '../analytics/ground.js';
import { TOOL_BY_NAME } from '../analytics/tools.js';
import { loadConfig } from '../config/loader.js';
import type { ModelConfig } from '../config/schema.js';
import { search, type SearchHit } from '../index/store.js';
import { embedQuery, makeChat } from '../llm/ollama.js';
import { SpecCompiler, type SpecResult } from '../semantic/compile.js';
import { ExampleStore } from '../semantic/examples.js';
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

const text = (m: BaseMessage): string =>
  typeof m.content === 'string' ? m.content : m.content.map((p) => ('text' in p && typeof p.text === 'string' ? p.text : '')).join('');
const onToken = (config: RunnableConfig | undefined): ((t: string) => void) | undefined => {
  const cb = config?.configurable?.['onToken'];
  return typeof cb === 'function' ? (cb as (t: string) => void) : undefined;
};
const onStatus = (config: RunnableConfig | undefined, msg: string): void => {
  const cb = config?.configurable?.['onStatus'];
  if (typeof cb === 'function') (cb as (m: string) => void)(msg);
};

/** Only short, referring messages ("and On-Hold?", "what about her?") need a rewrite model call. */
const FOLLOW_UP = /^(and|also|what about|how about|then|so|ok|okay)\b|\b(it|its|they|them|their|those|these|that|this|he|she|her|his|him|same|there|again)\b/i;
export const needsRewrite = (q: string): boolean => q.trim().split(/\s+/).length <= 10 || FOLLOW_UP.test(q);

const OUT_OF_SCOPE = 'I can only answer questions about the task-management data: tasks, domains (websites), people, QA reviews, annotations and the activity log. Try asking about one of those.';

/** Plans that ran and returned rows are kept; a plan identical to the last one means the model stands by it. */
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const isEmpty = (r: SpecResult): boolean => (r.mode === 'count' && r.count === 0) || (r.mode === 'list' && r.total === 0) || (r.mode === 'group' && r.total === 0);

export function buildGraph(deps: GraphDeps) {
  const extractor = new Extractor(deps.engine);
  deps.engine.onClear(() => extractor.clear());
  const examples = new ExampleStore();
  const understander = new Understander(deps.engine, examples);
  const compiler = new SpecCompiler(deps.engine, deps.db);

  const rewrite = async (s: S, config?: RunnableConfig) => {
    if (!s.history.length || !needsRewrite(s.question)) return { standalone: s.question };
    onStatus(config, 'understanding your follow-up…');
    const convo = s.history.slice(-6).map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${truncate(t.content, 500)}`).join('\n');
    const res = await makeChat(s.cfg, { temperature: 0 }).invoke([
      new SystemMessage('Rewrite the latest user message as ONE standalone question that makes sense without the conversation, resolving pronouns and omitted details (names, project codes, statuses, time ranges) from the conversation. If it is already standalone, return it unchanged. Output only the question, nothing else.'),
      new HumanMessage(`Conversation:\n${convo}\n\nLatest message: ${s.question}`),
    ]);
    const t = text(res).trim().replace(/^["'`]+|["'`]+$/g, '');
    return { standalone: t.length > 0 && t.length < 400 ? t : s.question };
  };

  const extract = async (s: S) => {
    try { return { extracted: await extractor.extract(s.standalone || s.question) }; }
    catch { return { extracted: undefined }; } // hints only: never fail the question because of them
  };

  const understand = async (s: S, config?: RunnableConfig) => {
    onStatus(config, s.attempts === 0 ? 'understanding the question…' : 'correcting the query…');
    const q = s.standalone || s.question;
    if (s.cfg.routerMode === 'rag') return { plan: { kind: 'text_lookup' } as Plan, attempts: s.attempts + 1, retry: false };
    try {
      const u = await understander.understand(s.cfg, { question: q, extracted: s.extracted, feedback: s.feedback });
      let plan = u.plan;
      if (s.cfg.routerMode === 'tools' && plan.kind === 'text_lookup') plan = { ...plan, kind: 'clarify', clarification: 'Which numbers or records do you want from the data?' };
      return { plan, attempts: s.attempts + 1, retry: false };
    } catch (e) {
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
    const { spec, notes } = await verifySpec(spec0, s.extracted, deps.engine).catch(() => ({ spec: spec0, notes: [] as string[] }));
    const extra = notes.length ? { notes } : {};
    try {
      const result = await compiler.run(spec);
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
    const { args, notes } = await groundArgs(tool, raw, s.extracted, deps.engine).catch(() => ({ args: raw as Record<string, unknown>, notes: [] as string[] }));
    const extra = notes.length ? { notes } : {};
    try {
      const output = await (TOOL_BY_NAME.get(tool) as NonNullable<ReturnType<typeof TOOL_BY_NAME.get>>).execute(args, { engine: deps.engine, db: deps.db });
      return { toolRuns: [{ tool, args, output, ...extra }] };
    } catch (e) {
      if (!(e instanceof ToolInputError)) throw e;
      return { toolRuns: [{ tool, args, error: e.message, ...extra }], ...(e instanceof ClarifyError ? { clarify: { question: e.question, options: e.options } } : {}) };
    }
  };

  const retrieve = async (s: S, config?: RunnableConfig) => {
    onStatus(config, 'searching records…');
    const q = await embedQuery(s.cfg, s.standalone || s.question);
    return { hits: search(deps.getDocs(), q, s.cfg.retrievalTopK, s.cfg.minScore) };
  };

  const respond = async (s: S, config?: RunnableConfig) => {
    const emit = onToken(config);
    const done = (out: string) => { emit?.(out); return { answer: out }; };
    const kind = s.plan?.kind;

    if (s.clarify) return done(clarifyMessage(s.clarify));
    if (kind === 'clarify' && s.plan?.clarification) return done(s.plan.options?.length ? clarifyMessage({ question: s.plan.clarification, options: s.plan.options }) : s.plan.clarification);
    if (kind === 'out_of_scope') return done(OUT_OF_SCOPE);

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
    const stream = await makeChat(s.cfg, good.length ? { temperature: Math.min(s.cfg.temperature, 0.1) } : {}).stream([
      new SystemMessage(s.cfg.systemPrompt ?? DEFAULT_ANSWER_PROMPT),
      new HumanMessage(`${recent ? `PREVIOUS CONVERSATION (for reference only):\n${recent}\n\n` : ''}${parts.join('\n\n')}\n\nQUESTION: ${s.standalone || s.question}`),
    ], config?.signal ? { signal: config.signal } : {});
    let out = '';
    for await (const chunk of stream) { const t = text(chunk); out += t; if (t && emit) emit(t); }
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
    .addEdge(START, 'rewrite')
    .addEdge('rewrite', 'extract')
    .addEdge('extract', 'understand')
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
  const started = Date.now();
  const out = await graph.invoke(
    { question, cfg, history },
    { configurable: { ...hooks }, recursionLimit: 30, ...(signal ? { signal } : {}) },
  );
  const route: Route = out.plan?.kind === 'text_lookup' ? 'rag' : 'analytics';
  if (cfg.logQueries && !process.env['NO_QUERY_LOG']) {
    logQuestion({
      at: new Date().toISOString(), seconds: Math.round((Date.now() - started) / 100) / 10, model: cfg.chatModel,
      question, standalone: out.standalone !== question ? out.standalone : undefined, plan: out.plan, attempts: out.attempts,
      extracted: out.extracted ? { mentions: out.extracted.mentions.map((m) => `${m.entity}.${m.field}=${m.text}`), people: out.extracted.people.map((p) => p.text), codes: out.extracted.codes, date: out.extracted.date } : undefined,
      tools: out.toolRuns.map((r) => ({ tool: r.tool, args: r.args, notes: r.notes, error: r.error, output: r.output ? JSON.stringify(r.output).slice(0, 1500) : undefined })),
      records: out.hits.map((h) => h.doc.title), clarify: out.clarify, answer: out.answer.slice(0, 2000),
    });
  }
  return { answer: out.answer, standalone: out.standalone, route, toolRuns: out.toolRuns, hits: out.hits, clarify: out.clarify, plan: out.plan };
}
