/**
 * The "understand" step: one structured-output model call that turns a question into a Plan (spec.ts).
 *
 * The prompt is assembled per question (no keyword routing):
 *  - pruned schema: only entities the question is about (from similar examples, recognised values, entity words)
 *  - value hints: real stored values, and the values/people/codes/dates recognised in the question
 *  - similar verified examples (dynamic few-shot, examples.ts)
 *  - business definitions (segments, metrics) and today's date
 * Repair rounds add the previous plan and the error/feedback so the model can fix it.
 *
 * Order matters for speed: the fixed rules come first so consecutive calls share a prompt prefix that Ollama does
 * not re-evaluate (KV-cache reuse); per-question parts (examples, question, feedback) come last.
 */
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { z } from 'zod';
import type { QueryEngine } from '../analytics/engine.js';
import type { Extracted } from '../analytics/extract.js';
import type { ModelConfig } from '../config/schema.js';
import { chatInvoke } from '../llm/ollama.js';
import { DATE_TOKENS_HELP, ymd } from './dates.js';
import type { Example, ExampleStore, ScoredExample } from './examples.js';
import { ENTITIES, ENTITY_NAMES, describeDefinitions, describeModel, fieldsOf, type EntityName } from './model.js';
import { PlanSchema, type Plan } from './spec.js';

const PLAN_JSON_SCHEMA = z.toJSONSchema(PlanSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;

/**
 * Fixed part of the planner prompt. It comes FIRST so it is a byte-identical prefix on every call: Ollama keeps the
 * KV cache of the previous request and only evaluates tokens after the common prefix, so on a 31B model the rules
 * are processed once, not once per question / self-correction round.
 */
const STATIC_PROMPT = `You translate questions about an internal task-management database into a JSON plan. Never answer from memory: the plan is run on the database.

RULES:
- kind "query" for anything about counts, lists, breakdowns, top/most, totals, averages, rates.
- mode: count = how many; list = show/list/which/give records; group = per/by/each/most/top/least; value = one total/average/rate.
- "which X has the most Y" = group by X, sort {"by":"value","dir":"desc"}, limit 1.
- Use segments for business terms (overdue/late, under development/in progress, open, completed task, delayed at least once).
- Copy stored values exactly as listed in the schema. People go in user fields by name as the user wrote it.
- Fields of a linked entity use the link name: on domains "task.department"; on tasks "domains.status"; on qa "domain.status".
- Dates: value is a token (${DATE_TOKENS_HELP}) or op "between" with ["YYYY-MM-DD","YYYY-MM-DD"]. A month without a year means the most recent one.
- Only add filters the question asks for. Words about the application itself ("in the dashboard", "the app shows", "the report says") are not filters; they are filters only when they describe records ("dashboard tasks", "app domains").
- kind "explain" when the user asks about or disputes an earlier answer: why, how it was calculated, or that the dashboard/another screen shows a different number.
- kind "clarify" only when the question cannot be understood at all; "out_of_scope" when it is not about this data.`;

/** Similar examples whose entity joins the pruned schema: the best one always, the next two only when close to it. */
const FOCUS_EXAMPLE_MARGIN = 0.08;

/** Example plans without empty defaults ([] filters/segments/groupBy/fields): same meaning, fewer prompt tokens. */
export function compactPlan(plan: Plan): unknown {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (typeof v !== 'object' || v === null) return v;
    return Object.fromEntries(Object.entries(v)
      .filter(([, x]) => x !== undefined && !(Array.isArray(x) && x.length === 0))
      .map(([k, x]) => [k, strip(x)]));
  };
  return strip(plan);
}

export interface UnderstandInput {
  question: string;
  extracted?: Extracted | undefined;
  /** Previous attempt and what was wrong with it (repair round). */
  feedback?: { plan: unknown; problem: string }[];
  signal?: AbortSignal | undefined;
}

export interface Understood { plan: Plan; examples: string[]; focus: EntityName[]; raw: string }

export class Understander {
  /** Schema + definitions text per (focus, value hints); cleared with the engine's caches (reindex). */
  private readonly schemaText = new Map<string, string>();

  constructor(private readonly engine: QueryEngine, private readonly examples: ExampleStore) {
    engine.onClear(() => this.schemaText.clear());
  }

  async understand(cfg: ModelConfig, input: UnderstandInput): Promise<Understood> {
    const similar = await this.examples.similarScored(cfg, input.question, 5);
    const focus = this.focus(similar, input.extracted);
    const system = await this.systemPrompt(focus, similar, input.extracted);
    const human = this.humanPrompt(input);
    // repeatPenalty 1: a repetition penalty works against JSON (braces, quotes and keys repeat by design).
    const raw = await chatInvoke('understand', cfg, [new SystemMessage(system), new HumanMessage(human)],
      { temperature: 0, numPredict: 500, repeatPenalty: 1, format: PLAN_JSON_SCHEMA }, input.signal);
    const plan = parsePlan(raw);
    return { plan, examples: similar.map((e) => e.q), focus, raw };
  }

  /** Schema pruning: entities from similar examples + recognised values + entity words, plus linked entities. */
  private focus(similar: ScoredExample[], ex: Extracted | undefined): EntityName[] {
    const set = new Set<EntityName>();
    const best = similar[0]?.score ?? 0;
    // A weakly similar example used to drag an unrelated entity (all its fields and values) into the prompt.
    for (const [i, e] of similar.slice(0, 3).entries()) {
      if (i > 0 && e.score < best - FOCUS_EXAMPLE_MARGIN) continue;
      if (e.plan.spec) set.add(e.plan.spec.entity);
    }
    if (ex?.entity) set.add(ex.entity);
    for (const m of ex?.mentions ?? []) set.add(m.entity);
    if (ex?.codes.length) { set.add('tasks'); set.add('domains'); }
    if (ex?.people.length) set.add('users');
    if (set.has('tasks') || set.has('domains')) { set.add('tasks'); set.add('domains'); }
    if (set.has('qa')) set.add('domains');
    return set.size ? ENTITY_NAMES.filter((e) => set.has(e)) : [...ENTITY_NAMES];
  }

  /** Real values for small enum fields of the focus entities (large ones, like Region, only when mentioned). */
  private async valueHints(focus: EntityName[], ex: Extracted | undefined): Promise<Record<string, string[]>> {
    const hints: Record<string, string[]> = {};
    const jobs = focus.flatMap((e) => Object.entries(fieldsOf(e)).filter(([, def]) => def.kind === 'enum').map(([name, def]) => ({ e, name, def })));
    // distinct() per field is cached by the engine; a cold start loads them in parallel instead of one by one.
    const values = await Promise.all(jobs.map((j) => this.engine.enumValues(j.e, j.def)));
    jobs.forEach(({ e, name }, i) => {
      const vals = values[i] as string[];
      if (vals.length <= 15) hints[`${e}.${name}`] = vals;
      else {
        const said = (ex?.mentions ?? []).filter((m) => m.entity === e && m.field === name).map((m) => m.text);
        if (said.length) hints[`${e}.${name}`] = said;
      }
    });
    return hints;
  }

  private async systemPrompt(focus: EntityName[], similar: Example[], ex: Extracted | undefined): Promise<string> {
    const hints = await this.valueHints(focus, ex);
    const key = JSON.stringify([focus, hints]);
    let schema = this.schemaText.get(key);
    if (!schema) {
      schema = `SCHEMA (only these entities, fields and links exist):\n${describeModel(focus, hints)}\n\nDEFINITIONS:\n${describeDefinitions(focus)}`;
      if (this.schemaText.size > 200) this.schemaText.clear();
      this.schemaText.set(key, schema);
    }
    const examples = similar.map((e) => `Q: ${e.q}\nA: ${JSON.stringify(compactPlan(e.plan))}`).join('\n');
    // Most stable first (rules), then today's date, the pruned schema, and the per-question examples last.
    return `${STATIC_PROMPT}

Today is ${ymd(new Date())}.

${schema}

EXAMPLES (verified):
${examples}`;
  }

  private humanPrompt(input: UnderstandInput): string {
    const ex = input.extracted;
    const notes: string[] = [];
    for (const m of ex?.mentions ?? []) notes.push(`"${m.text}" is a value of ${m.entity}.${m.field}`);
    for (const p of ex?.people ?? []) notes.push(`"${p.text}" is a person${p.names.length > 1 ? ` (${p.names.length} people match: ${p.names.slice(0, 4).join(', ')})` : p.names[0] !== p.text ? ` (${p.names[0] ?? ''})` : ''}`);
    for (const c of ex?.codes ?? []) notes.push(`${c} is a project code (projectCode)`);
    if (ex?.date) {
      const last = new Date(new Date(`${ex.date.toExclusive}T00:00:00Z`).getTime() - 86_400_000);
      notes.push(`"${ex.date.text}" = between ["${ex.date.from}","${ymd(last)}"]${ex.date.kind ? ` (${ex.date.kind} date)` : ''}`);
    }
    let text = `Question: ${input.question}`;
    if (notes.length) text += `\nRecognised in the question: ${notes.join('; ')}`;
    for (const f of input.feedback ?? []) text += `\n\nYour previous plan: ${JSON.stringify(f.plan)}\nProblem: ${f.problem}\nReturn a corrected plan.`;
    return text;
  }
}

/** Parses the model's JSON. Structured output makes this reliable; still tolerate code fences or extra text. */
export function parsePlan(raw: string): Plan {
  const start = raw.indexOf('{'); const end = raw.lastIndexOf('}');
  const json = start >= 0 && end > start ? raw.slice(start, end + 1) : raw;
  let obj: unknown;
  try { obj = JSON.parse(json); } catch { throw new PlanError('The plan was not valid JSON.', raw); }
  const p = PlanSchema.safeParse(obj);
  if (!p.success) throw new PlanError(`The plan did not match the schema: ${z.prettifyError(p.error)}`, obj);
  if (p.data.kind === 'query' && !p.data.spec) throw new PlanError('kind "query" needs a spec.', obj);
  return p.data;
}

export class PlanError extends Error { constructor(message: string, readonly plan: unknown) { super(message); } }

export { ENTITIES };
