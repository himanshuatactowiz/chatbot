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
import { CONTEXT_SHARE, fitPrompt, PromptTooLargeError } from '../llm/budget.js';
import { chatCall } from '../llm/ollama.js';
import { perfNote } from '../perf/metrics.js';
import { DATE_TOKENS_HELP, ymd } from './dates.js';
import type { Example, ExampleStore } from './examples.js';
import { Glossary, glossary as defaultGlossary } from './glossary.js';
import { PlanSchema, type Plan } from './spec.js';

const PLAN_JSON_SCHEMA = z.toJSONSchema(PlanSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;

const RULES = `You answer questions about an internal task-management MongoDB by writing a JSON plan. Never answer from memory: queries run on the database and the user sees the exact results.

ROUTES:
- "data": anything answerable from the records — counts, lists, breakdowns, rankings, KPIs, rates, comparisons, a person's work, reporting lines, targets, follow-ups, and "why is this number X / different" (write queries that check the difference).
- "record": details of specific named things — a project code (RD-655), a website/URL, or a person — e.g. "give information of OPS-276", "what is the region / platform / target date / TL / developer / frequency / sample file format of RD-655", "who works on <URL>". Give "entities" [{kind: "task"|"domain"|"user", key}] and no queries: the full record (task fields AND its domains: status, region, website, platform, developers, dates) is fetched and the question answered from it. Counting or comparing many records is "data", not "record".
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
- Follow-ups: use PREVIOUS ANSWER (its queries and results) to resolve "those", "same", "why", and keep its conditions unless the user changes them.

BUSINESS TERMS (dashboard definitions, config/glossary.json):
- When the question uses a defined term (see "Definitions for this question"), put the stage {"$term": "<term>"} where its conditions belong (usually first) and add only the other conditions asked. Never re-type or change a term's conditions, and never guess a status instead of a term.
- "How many tasks are <term / status>": the dashboard counts domain rows, so give BOTH numbers from domains: after the term, {"$group": {"_id": null, "domains": {"$sum": 1}, "tasks": {"$addToSet": "$taskId"}}} then {"$project": {"_id": 0, "domains": 1, "tasks": {"$size": "$tasks"}}}. A question that says "domains" or "websites" counts domains only.
- Completed on time vs late (without a term): $expr comparing "$completeDate" and "$targetDate".
- A business word that is not a defined term, not a stored value and could mean several things: use route "clarify" (options: the closest terms / stored values) instead of guessing.`;

export interface UnderstandInput {
  question: string;
  extracted?: Extracted | undefined;
  /** Previous answer of the conversation: its queries and a digest of its results (follow-ups, "why"). */
  previous?: string | undefined;
  /** A shorter version of `previous`, used when the prompt has to be trimmed to fit the context window. */
  previousShort?: string | undefined;
  /** Previous attempts and what was wrong with them (repair rounds). */
  feedback?: { plan: unknown; problem: string }[];
  signal?: AbortSignal | undefined;
}

export interface Understood { plan: Plan; examples: string[]; raw: string; /** What was shrunk to fit the context window. */ trimmed: string[] }

/** Example plans without empty defaults: same meaning, fewer prompt tokens. */
export function compactPlan(plan: Plan): unknown {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (typeof v !== 'object' || v === null) return v;
    return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined && !(Array.isArray(x) && x.length === 0)).map(([k, x]) => [k, strip(x)]));
  };
  return strip(plan);
}

function formatField(f: ScannedField, maxValues = 25): string {
  let kind: string;
  if (f.type === 'objectId' && f.ref === 'users') kind = `user id${f.isArray ? '(s)' : ''}`;
  else if (f.type === 'objectId' && f.ref === 'tasks') kind = 'task id (shown as project code)';
  else if (f.type === 'objectId' && f.ref) kind = `id of ${f.ref}`;
  else if (f.distinctValues?.length) {
    const vals = f.distinctValues.slice(0, maxValues).join(' | ');
    const extra = f.distinctValues.length > maxValues ? ` … +${f.distinctValues.length - maxValues} more` : '';
    const idle = f.inactiveValues?.length ? `; no records right now: ${f.inactiveValues.join(', ')}` : '';
    kind = `enum: ${vals}${extra}${idle}`;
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

/** Stored values listed per enum field in the full schema, and when the prompt has to be trimmed. */
const SCHEMA_VALUES_FULL = 25;
const SCHEMA_VALUES_SHORT = 8;

export class Understander {
  private readonly schema = new Map<number, Promise<string>>();

  constructor(private readonly engine: QueryEngine, private readonly examples: ExampleStore, private readonly glossary: Glossary = defaultGlossary) {
    engine.onClear(() => { this.schema.clear(); });
  }

  async understand(cfg: ModelConfig, input: UnderstandInput): Promise<Understood> {
    const [similar, schemaFull, schemaShort, terms] = await Promise.all([
      this.examples.similar(cfg, input.question, 5), this.schemaText(SCHEMA_VALUES_FULL), this.schemaText(SCHEMA_VALUES_SHORT),
      this.glossary.relevant(cfg, input.question),
    ]);
    const exampleText = (n: number): string => similar.slice(0, n).map((e: Example) => `Q: ${e.q}\nA: ${JSON.stringify(compactPlan(e.plan))}`).join('\n');
    const definitions = (n: number): string => (n && terms.length ? `\nDefinitions for this question:\n${terms.slice(0, n).map((t) => Glossary.describe(t)).join('\n')}` : '');
    // Term names are static (cached prefix); the full definitions of the terms that fit go with the question.
    const termNames = this.glossary.terms().filter((t) => t.stages).map((t) => t.term).join(', ');
    const fixed = `${RULES}\n\n`;
    const afterSchema = `\n\nDEFINED TERMS (for {"$term": …}): ${termNames}\n\nToday is ${ymd(new Date())}.\n\nEXAMPLES (verified):\n`;

    // Fit prompt + reply cap in the context window: shrink the least important parts first; the rules never shrink.
    const cap = cfg.plannerMaxTokens;
    const limit = Math.floor(cfg.numCtx * CONTEXT_SHARE) - cap;
    const fitted = fitPrompt([
      { name: 'fixed', variants: [fixed + afterSchema] },
      { name: 'schema values', variants: [schemaFull, schemaShort] },
      { name: 'examples', variants: [5, 3, 1].map(exampleText) },
      { name: 'definitions', variants: [definitions(4), definitions(2)] },
      { name: 'previous answer', variants: [this.humanPrompt(input, input.previous), this.humanPrompt(input, input.previousShort ?? input.previous)] },
    ], ['examples', 'definitions', 'previous answer', 'examples', 'schema values'], limit, (n, a, b) => (
      n === 'examples' ? `examples ${[5, 3, 1][a]} → ${[5, 3, 1][b]}` : n === 'definitions' ? 'definitions 4 → 2' : n === 'schema values' ? `values per field ${SCHEMA_VALUES_FULL} → ${SCHEMA_VALUES_SHORT}` : `${n} shortened`));
    if (!fitted.fits) {
      throw new PromptTooLargeError(`This question needs about ${fitted.estTokens} prompt tokens even after trimming (${fitted.trimmed.join(', ')}), plus ${cap} for the reply, which does not fit the model's context window (numCtx ${cfg.numCtx}). Raise numCtx or lower plannerMaxTokens in the settings.`);
    }
    if (fitted.trimmed.length) {
      perfNote(`prompt trimmed to fit numCtx ${cfg.numCtx}: ${fitted.trimmed.join(', ')}`);
      console.warn(`[understand] prompt trimmed (~${fitted.estTokens} tokens + ${cap} reply > ${limit + cap}): ${fitted.trimmed.join(', ')}`);
    }
    const t = fitted.text;
    const system = `${fixed}${t['schema values'] ?? ''}${afterSchema}${t['examples'] ?? ''}`;
    const human = `${t['previous answer'] ?? ''}${t['definitions'] ?? ''}`;
    const messages = [new SystemMessage(system), new HumanMessage(human)];
    const isRetry = (input.feedback?.length ?? 0) > 0;
    const call = (numPredict: number) => chatCall('understand', cfg, messages, { temperature: isRetry ? 0.1 : 0, numPredict, format: PLAN_JSON_SCHEMA }, input.signal);

    // A plan cut off by the cap is invalid JSON: retry once with double the cap if it still fits, else ask for a
    // simpler plan (the repair round). Continuing a cut-off JSON reply does not work: the schema restarts it.
    let r = await call(cap);
    if (r.truncated) {
      const bigger = Math.min(cap * 2, 16384);
      const room = Math.floor(cfg.numCtx * CONTEXT_SHARE) - fitted.estTokens;
      if (bigger > cap && bigger <= room) {
        perfNote(`plan cut off at ${cap} tokens, retried with ${bigger}`);
        r = await call(bigger);
      }
      if (r.truncated) throw new PlanError(`The plan was cut off at ${r.outputTokens ?? cap} tokens (plannerMaxTokens ${cap}) before it was complete.`, r.text);
    }
    return { plan: parsePlan(r.text), examples: similar.map((e) => e.q), raw: r.text, trimmed: fitted.trimmed };
  }

  /** Scanned schema with real stored values (up to `maxValues` per field); built once per size (cleared on reindex) so it is a stable, cached prompt prefix. */
  private schemaText(maxValues: number): Promise<string> {
    let text = this.schema.get(maxValues);
    if (!text) {
      text = this.buildSchemaText(maxValues);
      this.schema.set(maxValues, text);
      text.catch(() => { this.schema.delete(maxValues); });
    }
    return text;
  }

  private async buildSchemaText(maxValues: number): Promise<string> {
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
        shown.push(formatField(f, maxValues));
      }
      lines.push(`- ${col.collection}${col.description ? `: ${col.description}` : ''}\n  ${shown.join(', ')}`);
    }
    return lines.join('\n');
  }

  private humanPrompt(input: UnderstandInput, previous = input.previous): string {
    const ex = input.extracted;
    const notes: string[] = [];
    for (const m of ex?.mentions ?? []) {
      notes.push(`"${m.text}" is a stored value "${m.value}" of ${m.collection}.${m.path}`);
    }
    for (const p of ex?.people ?? []) {
      notes.push(`"${p.text}" is a person${p.names.length > 1 ? ` (${p.names.length} people match: ${p.names.slice(0, 4).join(', ')})` : p.names[0] !== p.text ? ` (${p.names[0] ?? ''})` : ''}`);
    }
    for (const c of ex?.codes ?? []) notes.push(`${c} is a project code`);
    for (const s of ex?.sites ?? []) {
      notes.push(s.names.length === 1
        ? `"${s.text}" is the website (domain) "${s.names[0] ?? ''}" of task ${s.tasks.join(', ')}: match it with {"name": "${s.names[0] ?? ''}"} on domains`
        : `"${s.text}" matches ${s.names.length} websites (domains.name): ${s.names.join(' | ')} (tasks ${s.tasks.join(', ')})`);
    }
    let text = '';
    if (previous) text += `PREVIOUS ANSWER:\n${previous}\n\n`;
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
