/**
 * The "understand" step: one structured-output model call that turns a question into a Plan (spec.ts).
 *
 * The prompt is assembled per question (no keyword routing):
 *  - pruned schema: only entities the question is about (from similar examples, recognised values, entity words)
 *  - value hints: real stored values, and the values/people/codes/dates recognised in the question
 *  - similar verified examples (dynamic few-shot, examples.ts)
 *  - business definitions (segments, metrics) and today's date
 * Repair rounds add the previous plan and the error/feedback so the model can fix it.
 */
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { z } from 'zod';
import type { QueryEngine } from '../analytics/engine.js';
import type { Extracted } from '../analytics/extract.js';
import type { ModelConfig } from '../config/schema.js';
import { makeChat } from '../llm/ollama.js';
import { DATE_TOKENS_HELP, ymd } from './dates.js';
import type { Example, ExampleStore } from './examples.js';
import { ENTITIES, ENTITY_NAMES, describeDefinitions, describeModel, fieldsOf, type EntityName } from './model.js';
import { PlanSchema, type Plan } from './spec.js';

const PLAN_JSON_SCHEMA = z.toJSONSchema(PlanSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;

export interface UnderstandInput {
  question: string;
  extracted?: Extracted | undefined;
  /** Previous attempt and what was wrong with it (repair round). */
  feedback?: { plan: unknown; problem: string }[];
}

export interface Understood { plan: Plan; examples: string[]; focus: EntityName[]; raw: string }

export class Understander {
  constructor(private readonly engine: QueryEngine, private readonly examples: ExampleStore) {}

  async understand(cfg: ModelConfig, input: UnderstandInput): Promise<Understood> {
    const similar = await this.examples.similar(cfg, input.question, 5);
    const focus = this.focus(similar, input.extracted);
    const system = await this.systemPrompt(focus, similar, input.extracted);
    const human = this.humanPrompt(input);
    const chat = makeChat(cfg, { temperature: 0, numPredict: 500, format: PLAN_JSON_SCHEMA });
    const res = await chat.invoke([new SystemMessage(system), new HumanMessage(human)]);
    const raw = typeof res.content === 'string' ? res.content : res.content.map((p) => ('text' in p ? String(p.text) : '')).join('');
    const plan = parsePlan(raw);
    return { plan, examples: similar.map((e) => e.q), focus, raw };
  }

  /** Schema pruning: entities from similar examples + recognised values + entity words, plus tasks<->domains. */
  private focus(similar: Example[], ex: Extracted | undefined): EntityName[] {
    const set = new Set<EntityName>();
    for (const e of similar.slice(0, 3)) if (e.plan.spec) set.add(e.plan.spec.entity);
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
    for (const e of focus) {
      for (const [name, def] of Object.entries(fieldsOf(e))) {
        if (def.kind !== 'enum') continue;
        const vals = await this.engine.enumValues(e, def);
        if (vals.length <= 15) hints[`${e}.${name}`] = vals;
        else {
          const said = (ex?.mentions ?? []).filter((m) => m.entity === e && m.field === name).map((m) => m.text);
          if (said.length) hints[`${e}.${name}`] = said;
        }
      }
    }
    return hints;
  }

  private async systemPrompt(focus: EntityName[], similar: Example[], ex: Extracted | undefined): Promise<string> {
    const hints = await this.valueHints(focus, ex);
    const examples = similar.map((e) => `Q: ${e.q}\nA: ${JSON.stringify(e.plan)}`).join('\n');
    return `You translate questions about an internal task-management database into a JSON plan. Never answer from memory: the plan is run on the database.
Today is ${ymd(new Date())}.

SCHEMA (only these entities, fields and links exist):
${describeModel(focus, hints)}

DEFINITIONS:
${describeDefinitions(focus)}

RULES:
- kind "query" for anything about counts, lists, breakdowns, top/most, totals, averages, rates.
- mode: count = how many; list = show/list/which/give records; group = per/by/each/most/top/least; value = one total/average/rate.
- "which X has the most Y" = group by X, sort {"by":"value","dir":"desc"}, limit 1.
- Use segments for business terms (overdue/late, under development/in progress, open, completed task, delayed at least once).
- Copy stored values exactly as listed above. People go in user fields by name as the user wrote it.
- Fields of a linked entity use the link name: on domains "task.department"; on tasks "domains.status"; on qa "domain.status".
- Dates: value is a token (${DATE_TOKENS_HELP}) or op "between" with ["YYYY-MM-DD","YYYY-MM-DD"]. A month without a year means the most recent one.
- Only add filters the question asks for.
- kind "clarify" only when the question cannot be understood at all; "out_of_scope" when it is not about this data.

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
