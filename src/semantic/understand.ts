/**
 * The planner: one structured-output model call that turns a question into a Plan (spec.ts): a route and, for data
 * questions, MongoDB aggregation pipelines with macros. Nothing is routed by keywords and nothing is predefined per
 * question type; the model composes pipelines from the schema, the business definitions and verified examples.
 *
 * Prompt layout, most stable first so Ollama reuses the KV cache of the common prefix between calls:
 *   rules + full schema (fields, real stored values) + definitions   (static until the data's values change)
 *   today's date                                                       (changes daily)
 *   similar verified examples                                          (per question)
 *   question, recognised values, previous answer, repair feedback      (human message)
 */
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { CATALOG, type EntityDef, type EntityName } from '../analytics/catalog.js';
import type { QueryEngine } from '../analytics/engine.js';
import type { Extracted } from '../analytics/extract.js';
import type { ModelConfig } from '../config/schema.js';
import { chatInvoke } from '../llm/ollama.js';
import { EXTRA_COLLECTIONS, LINKS } from '../query/schema.js';
import { DATE_TOKENS_HELP, ymd } from './dates.js';
import type { Example, ExampleStore } from './examples.js';
import { METRICS, SEGMENTS } from './model.js';
import { PlanSchema, type Plan } from './spec.js';

const PLAN_JSON_SCHEMA = z.toJSONSchema(PlanSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;

const RULES = `You answer questions about an internal task-management MongoDB (web-data-extraction projects) by writing a JSON plan. Never answer from memory: queries run on the database and the user sees the exact results.

ROUTES:
- "data": anything answerable from the records — counts, lists, breakdowns, rankings, KPIs, rates, comparisons, a person's work, reporting lines, team-lead targets, follow-ups, and "why is this number X / different from the dashboard" (write queries that check the difference).
- "rag": describe or explain the text of specific records (what project X is about, POC details, what a role's permissions are).
- "clarify": the question cannot be understood (give clarification + options). "out_of_scope": not about this data.

QUERIES (route "data"): 1 to 3 queries, each {purpose, collection, pipeline}.
- purpose: one plain sentence saying exactly what is counted/listed, with its conditions.
- Read-only aggregation stages: $match $group $project $addFields $set $unwind $lookup $graphLookup(users only) $sort $limit $skip $count $facet $bucket $sortByCount $replaceRoot.
- Use only the collections and field paths listed below; copy stored values exactly as listed.
- Only add conditions the question asks for: no isActive / active_user unless the user says active or current, no status, date or role filter they did not mention.
- People: {"$user": "<name as the user wrote it>"} on user-id fields (never a name string). Project codes: {"$task": "RD-652"} on taskId.
- Dates: {"<dateField>": {"$inPeriod": "last_month"}} or {"$inPeriod": ["2026-11-01","2026-11-30"]} (inclusive days). Tokens: ${DATE_TOKENS_HELP}. Inside expressions: {"$periodStart": "this_month"}, {"$periodEnd": "this_month"}, {"$now": true}.
- Business terms: a segment as a $match condition, e.g. {"$match": {"$segment": "overdue"}} (definitions below). Segments only work on their own collection.
- Ids in results are shown as names automatically (users -> name, tasks -> project code, domains -> name): group by "$developers" (after $unwind) or "$taskId" directly.
- Counting: {"$count": "count"} for a single number; grouped counts with {"$group": {"_id": "$field", "count": {"$sum": 1}}} then $sort.
- Rates and KPIs: compute parts with $sum + $cond in $group, then a ratio with $divide in $project/$addFields; percentages ×100 and $round to 1 decimal; guard zero denominators with $cond.
- Field-to-field comparisons use $expr, e.g. {"$match": {"$expr": {"$gt": ["$completeDate", "$targetDate"]}}}.
- "top N" = $sort + $limit N. Lists: $project the useful columns (no _id unless it is the label). Rows are capped at 200.
- Records belonging to deleted tasks are excluded automatically.
- present.kind: "number" for one value, "table" for rows, "chart" for trends over time or breakdowns worth plotting.
- termsNotUsed: every value under "Recognised in the question" must be used in a query or listed here with the reason (e.g. {"term": "dashboard", "reason": "refers to the app screen, not the Dashboard task type"}).
- Follow-ups: use PREVIOUS ANSWER (its queries and results) to resolve "those", "same", "why", and keep its conditions unless the user changes them.`;

export interface UnderstandInput {
  question: string;
  extracted?: Extracted | undefined;
  /** Previous answer of the conversation: its queries and a digest of its results (follow-ups, "why"). */
  previous?: string | undefined;
  /** Previous attempts and what was wrong with them (repair rounds). */
  feedback?: { plan: unknown; problem: string }[];
  signal?: AbortSignal | undefined;
}

export interface Understood { plan: Plan; examples: string[]; raw: string }

/** Example plans without empty defaults: same meaning, fewer prompt tokens. */
export function compactPlan(plan: Plan): unknown {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (typeof v !== 'object' || v === null) return v;
    return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined && !(Array.isArray(x) && x.length === 0)).map(([k, x]) => [k, strip(x)]));
  };
  return strip(plan);
}

export class Understander {
  private schema: Promise<string> | undefined;

  constructor(private readonly engine: QueryEngine, private readonly examples: ExampleStore) {
    engine.onClear(() => { this.schema = undefined; });
  }

  async understand(cfg: ModelConfig, input: UnderstandInput): Promise<Understood> {
    const [similar, schema] = await Promise.all([this.examples.similar(cfg, input.question, 5), this.schemaText()]);
    const examples = similar.map((e: Example) => `Q: ${e.q}\nA: ${JSON.stringify(compactPlan(e.plan))}`).join('\n');
    const system = `${RULES}\n\n${schema}\n\nToday is ${ymd(new Date())}.\n\nEXAMPLES (verified):\n${examples}`;
    // repeatPenalty 1: a repetition penalty works against JSON. 900 tokens: pipelines are longer than flat specs.
    const raw = await chatInvoke('understand', cfg, [new SystemMessage(system), new HumanMessage(this.humanPrompt(input))],
      { temperature: 0, numPredict: 900, repeatPenalty: 1, format: PLAN_JSON_SCHEMA }, input.signal);
    return { plan: parsePlan(raw), examples: similar.map((e) => e.q), raw };
  }

  /** Full schema with real stored values; built once (cleared on reindex) so it is a stable, cached prompt prefix. */
  private schemaText(): Promise<string> {
    this.schema ??= (async () => {
      const lines: string[] = ['COLLECTIONS AND FIELDS (path: kind; values):'];
      for (const [entity, def] of Object.entries(CATALOG) as [EntityName, EntityDef][]) {
        const fields = await Promise.all(Object.values(def.fields).map(async (f) => {
          let kind: string = f.kind;
          if (f.kind === 'user') kind = 'user id(s)';
          else if (f.kind === 'taskcode') kind = 'task id (shown as project code)';
          else if (f.kind === 'enum') {
            const vals = await this.engine.enumValues(entity, f);
            kind = vals.length <= 16 ? `enum: ${vals.join(' | ')}` : `text (${vals.length} values, e.g. ${vals.slice(0, 6).join(' | ')})`;
          }
          return `${f.path} (${kind})`;
        }));
        const links = Object.entries(LINKS[def.collection as keyof typeof LINKS] ?? {}).filter(([k]) => !Object.values(def.fields).some((f) => f.path === k)).map(([k, to]) => `${k} (id of ${to})`);
        lines.push(`- ${def.collection}: ${def.description}\n  ${[...fields, ...links].join(', ')}`);
      }
      for (const [c, d] of Object.entries(EXTRA_COLLECTIONS)) lines.push(`- ${c}: ${d}`);
      lines.push('', 'SEGMENTS ({"$segment": name} in $match):');
      for (const [k, s] of Object.entries(SEGMENTS)) lines.push(`- ${k} (${CATALOG[s.entity].collection}): ${s.description}`);
      lines.push('', 'METRIC DEFINITIONS (compute them with $group):');
      for (const [k, m] of Object.entries(METRICS)) lines.push(`- ${k} (${CATALOG[m.entity].collection}): ${m.description}`);
      return lines.join('\n');
    })();
    this.schema.catch(() => { this.schema = undefined; });
    return this.schema;
  }

  private humanPrompt(input: UnderstandInput): string {
    const ex = input.extracted;
    const notes: string[] = [];
    for (const m of ex?.mentions ?? []) {
      const def = CATALOG[m.entity] as EntityDef;
      notes.push(`"${m.text}" looks like a value of ${def.collection}.${def.fields[m.field]?.path ?? m.field}`);
    }
    for (const p of ex?.people ?? []) notes.push(`"${p.text}" is a person${p.names.length > 1 ? ` (${p.names.length} people match: ${p.names.slice(0, 4).join(', ')})` : p.names[0] !== p.text ? ` (${p.names[0] ?? ''})` : ''}`);
    for (const c of ex?.codes ?? []) notes.push(`${c} is a project code`);
    if (ex?.date) {
      const last = new Date(new Date(`${ex.date.toExclusive}T00:00:00Z`).getTime() - 86_400_000);
      notes.push(`"${ex.date.text}" = {"$inPeriod": ["${ex.date.from}","${ymd(last)}"]}${ex.date.kind ? ` (${ex.date.kind} date)` : ''}`);
    }
    let text = '';
    if (input.previous) text += `PREVIOUS ANSWER:\n${input.previous}\n\n`;
    text += `Question: ${input.question}`;
    if (notes.length) text += `\nRecognised in the question: ${notes.join('; ')}`;
    for (const f of input.feedback ?? []) text += `\n\nYour previous plan: ${JSON.stringify(f.plan).slice(0, 2500)}\nProblem: ${f.problem}\nReturn a corrected plan.`;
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
  if (p.data.route === 'data' && !p.data.queries.length) throw new PlanError('route "data" needs at least one query.', obj);
  return p.data;
}

export class PlanError extends Error { constructor(message: string, readonly plan: unknown) { super(message); } }
