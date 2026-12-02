/**
 * The planner: one structured-output model call that turns a question into a Plan (spec.ts): a route and, for data
 * questions, MongoDB aggregation pipelines with macros. Nothing is routed by keywords and nothing is predefined per
 * question type; the model composes pipelines from the scanned database schema and verified examples.
 *
 * Prompt layout, most stable first so Ollama reuses the KV cache of the common prefix between calls:
 *   rules + full scanned schema (fields, real stored values)   (static until re-index)
 *   today's date                                               (changes daily)
 *   similar verified examples                                  (per question)
 *   question, recognised values, previous answer, feedback     (human message)
 */
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { z } from 'zod';
import type { QueryEngine } from '../analytics/engine.js';
import type { Extracted } from '../analytics/extract.js';
import type { ModelConfig } from '../config/schema.js';
import type { ScannedField } from '../db/schema-scan.js';
import { chatInvoke } from '../llm/ollama.js';
import { currentMetrics } from '../perf/metrics.js';
import { DATE_TOKENS_HELP, ymd } from './dates.js';
import type { Example, ExampleStore } from './examples.js';
import { PlanSchema, type Plan } from './spec.js';

const PLAN_JSON_SCHEMA = z.toJSONSchema(PlanSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;

const RULES = `You answer questions about an internal task-management MongoDB by writing a JSON plan. Never answer from memory: queries run on the database and the user sees the exact results.

ROUTES:
- "data": anything answerable from the records — counts, lists, breakdowns, rankings, KPIs, rates, comparisons, a person's work, reporting lines, targets, follow-ups, and "why is this number X / different" (write queries that check the difference).
- "rag": describe or explain the text of specific records (what a project is about, brief details, what a role's permissions are).
- "clarify": the question cannot be understood (give clarification + options). "out_of_scope": not about this data.

QUERIES (route "data"): 1 to 3 queries, each {purpose, collection, pipeline}.
- purpose: one plain sentence saying exactly what is counted/listed, with its conditions.
- Read-only aggregation stages: $match $group $project $addFields $set $unwind $lookup $graphLookup(users only) $sort $limit $skip $count $facet $bucket $sortByCount $replaceRoot.
- Use only the collections and field paths listed below; copy stored values exactly as listed.
- Only add conditions the question asks for: do not invent extra status, date, active, or role filters they did not mention.
- People: {"$user": "<name as the user wrote it>"} on user-id fields (never a name string). Project codes: {"$task": "RD-652"} on taskId.
- Dates: {"<dateField>": {"$inPeriod": "last_month"}} or {"$inPeriod": ["2026-11-01","2026-11-30"]} (inclusive days). Tokens: ${DATE_TOKENS_HELP}. Inside expressions: {"$periodStart": "this_month"}, {"$periodEnd": "this_month"}, {"$now": true}.
- Ids in results are shown as names automatically (users -> name, tasks -> project code, domains -> name): group by "$developers" (after $unwind) or "$taskId" directly.
- Counting: {"$count": "count"} for a single number; grouped counts with {"$group": {"_id": "$field", "count": {"$sum": 1}}} then $sort.
- Rates and KPIs: compute parts with $sum + $cond in $group, then a ratio with $divide in $project/$addFields; percentages ×100 and $round to 1 decimal; guard zero denominators with $cond.
- Field-to-field comparisons use $expr, e.g. {"$match": {"$expr": {"$gt": ["$completeDate", "$targetDate"]}}}.
- "top N" = $sort + $limit N. Lists: $project the useful columns (no _id unless it is the label). Rows are capped at 200.
- Records belonging to deleted tasks are excluded automatically.
- present.kind: "number" for one value, "table" for rows, "chart" for trends over time or breakdowns worth plotting.
- termsNotUsed: if a value under "Recognised in the question" is not a filter condition, list it here with the reason (e.g. {"term": "<word>", "reason": "not used as a filter"}).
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

function formatField(f: ScannedField): string {
  let kind: string;
  if (f.type === 'objectId' && f.ref === 'users') kind = `user id${f.isArray ? '(s)' : ''}`;
  else if (f.type === 'objectId' && f.ref === 'tasks') kind = 'task id (shown as project code)';
  else if (f.type === 'objectId' && f.ref) kind = `id of ${f.ref}`;
  else if (f.distinctValues?.length) {
    const vals = f.distinctValues.slice(0, 25).join(' | ');
    const extra = f.distinctValues.length > 25 ? ` … +${f.distinctValues.length - 25} more` : '';
    kind = `enum: ${vals}${extra}`;
  } else if (f.type === 'string') kind = f.isArray ? 'text[]' : 'text';
  else kind = `${f.type}${f.isArray ? '[]' : ''}`;
  const entry = `${f.path} (${kind}${f.description ? ` — ${f.description}` : ''})`;
  return entry.length > 200 ? `${entry.slice(0, 199)}…` : entry;
}

function collapseDynamicRoot(root: string, fields: ScannedField[]): string {
  const seg2Set = new Set<string>();
  const seg3Counts = new Map<string, number>();
  for (const f of fields) {
    const parts = f.path.split('.');
    if (parts[1]) seg2Set.add(parts[1]);
    if (parts[2]) seg3Counts.set(parts[2], (seg3Counts.get(parts[2]) ?? 0) + 1);
  }
  const hasRepeatingSeg3 = [...seg3Counts.values()].some((n) => n > 1);
  if (seg2Set.size > 1 && hasRepeatingSeg3) {
    const keys = [...seg2Set].slice(0, 3).join(', ');
    const subkeys = [...seg3Counts.keys()].slice(0, 8).join(', ');
    const more = seg3Counts.size > 8 ? ', …' : '';
    return `${root} (object keyed by dynamic key, e.g. ${keys}; each value has: ${subkeys}${more})`;
  }
  return `${root} (nested object/array)`;
}

export class Understander {
  private schema: Promise<string> | undefined;
  private warnedSchemaSize = false;

  constructor(private readonly engine: QueryEngine, private readonly examples: ExampleStore) {
    engine.onClear(() => { this.schema = undefined; this.warnedSchemaSize = false; });
  }

  async understand(cfg: ModelConfig, input: UnderstandInput): Promise<Understood> {
    const [similar, schema] = await Promise.all([this.examples.similar(cfg, input.question, 5), this.schemaText()]);
    const staticChars = RULES.length + schema.length;
    const estTokens = Math.ceil(staticChars / 3.5);
    const projected = estTokens + 1000 + 1500;
    if (!this.warnedSchemaSize && projected > 0.9 * cfg.numCtx) {
      this.warnedSchemaSize = true;
      console.warn(`[understand] RULES + schema is ~${estTokens} est. tokens (${staticChars} chars); with examples+output (~${projected}) it exceeds 90% of numCtx (${cfg.numCtx}).`);
    }
    const examples = similar.map((e: Example) => `Q: ${e.q}\nA: ${JSON.stringify(compactPlan(e.plan))}`).join('\n');
    const system = `${RULES}\n\n${schema}\n\nToday is ${ymd(new Date())}.\n\nEXAMPLES (verified):\n${examples}`;
    const isRetry = (input.feedback?.length ?? 0) > 0;
    const raw = await chatInvoke('understand', cfg, [new SystemMessage(system), new HumanMessage(this.humanPrompt(input))],
      { temperature: isRetry ? 0.1 : 0, numPredict: 1500, format: PLAN_JSON_SCHEMA }, input.signal);
    const lastLlm = currentMetrics()?.llm.at(-1);
    if (lastLlm?.stage === 'understand' && lastLlm.promptTokens !== undefined && lastLlm.promptTokens > 0.9 * cfg.numCtx) {
      console.warn(`[understand] promptTokens=${lastLlm.promptTokens} approaches/exceeds numCtx=${cfg.numCtx}`);
    }
    return { plan: parsePlan(raw), examples: similar.map((e) => e.q), raw };
  }

  /** Full scanned schema with real stored values; built once (cleared on reindex) so it is a stable, cached prompt prefix. */
  private schemaText(): Promise<string> {
    this.schema ??= (async () => {
      const scanned = await this.engine.getSchema();
      const lines: string[] = ['COLLECTIONS AND FIELDS (path: kind; values):'];
      for (const col of Object.values(scanned.collections)) {
        const allFields = Object.values(col.fields);
        // Collapse very wide nested objects/arrays (e.g. dynamic rule keys) to keep the prompt compact.
        const byRoot = new Map<string, ScannedField[]>();
        for (const f of allFields) {
          const root = f.path.split('.')[0] as string;
          const list = byRoot.get(root) ?? [];
          list.push(f);
          byRoot.set(root, list);
        }
        const collapsed = new Set<string>();
        const shown: string[] = [];
        for (const f of allFields) {
          const root = f.path.split('.')[0] as string;
          const rootFields = byRoot.get(root) ?? [];
          if (rootFields.length > 20 && f.path.includes('.')) {
            if (!collapsed.has(root)) {
              collapsed.add(root);
              shown.push(collapseDynamicRoot(root, rootFields));
            }
            continue;
          }
          shown.push(formatField(f));
        }
        lines.push(`- ${col.collection}${col.description ? `: ${col.description}` : ''}\n  ${shown.join(', ')}`);
      }
      return lines.join('\n');
    })();
    this.schema.catch(() => { this.schema = undefined; });
    return this.schema;
  }

  private humanPrompt(input: UnderstandInput): string {
    const ex = input.extracted;
    const notes: string[] = [];
    for (const m of ex?.mentions ?? []) {
      notes.push(`"${m.text}" is a stored value "${m.value}" of ${m.collection}.${m.path}`);
    }
    for (const p of ex?.people ?? []) {
      notes.push(`"${p.text}" is a person${p.names.length > 1 ? ` (${p.names.length} people match: ${p.names.slice(0, 4).join(', ')})` : p.names[0] !== p.text ? ` (${p.names[0] ?? ''})` : ''}`);
    }
    for (const c of ex?.codes ?? []) notes.push(`${c} is a project code`);
    let text = '';
    if (input.previous) text += `PREVIOUS ANSWER:\n${input.previous}\n\n`;
    text += `Question: ${input.question}`;
    if (notes.length) text += `\nRecognised in the question: ${notes.join('; ')}`;
    for (const f of input.feedback ?? []) {
      if (typeof f.plan === 'string') {
        text += `\n\nProblem: ${f.problem} Write a single, simpler query and return valid JSON.`;
      } else {
        text += `\n\nYour previous plan: ${JSON.stringify(f.plan).slice(0, 2500)}\nProblem: ${f.problem}\nReturn a corrected plan.`;
      }
    }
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
