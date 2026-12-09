/**
 * Step 3 of understanding: the model picks the metric and, for every numbered item of the reading, what stands for it,
 * only from the candidates code found for this question (match.ts). The JSON schema is built per question: one
 * required decision per item, whose values are that item's own candidates or "none". So no item can be left out,
 * used twice, or given a field from elsewhere, and "nothing here fits" is an answer instead of a guess. Grouping,
 * sorting, list/count and the period come from the reading, in code (verify.ts).
 */
import { z } from 'zod';
import type { Config } from '../config.js';
import { chatJson, type CallOptions, type Message, type OnCall } from '../llm.js';
import { getMetric } from '../metrics/catalog.js';
import type { Metric } from '../metrics/types.js';
import { examplesBlock, type Similar } from './examples.js';
import { compactForm, FILTER_OPS, type Form } from './form.js';
import type { Candidate, Entry, Item, Matched } from './match.js';
import type { Reading } from './read.js';

/** An item's decision when none of its candidates means it. */
export const NONE = 'none';

const DecisionSchema = z.object({
  use: z.string().default(NONE),
  value: z.string().default(''),
  op: z.enum(FILTER_OPS).catch('eq'),
});

export const PickSchema = z.object({
  /** Per item number (as a string): the key of the candidate that stands for it, or "none". */
  items: z.record(z.string(), DecisionSchema).default({}),
  metric: z.string().default(''),
});

export type Choice = z.infer<typeof PickSchema>;
export type Decision = z.infer<typeof DecisionSchema>;

export interface PickInput {
  question: string;
  reading: Reading;
  matched: Matched;
  previous?: { question: string; form: Form } | undefined;
  /** Solved questions close to this one (examples.ts). */
  examples?: readonly Similar[] | undefined;
}

/** The key a candidate is chosen by: "metric:on_hold", "status=QA Running", "field:region", "date:created". */
export function candidateKey(e: Entry): string {
  if (e.kind === 'metric') return `metric:${e.id}`;
  if (e.kind === 'value') return `${e.id}=${e.value ?? ''}`;
  if (e.kind === 'date') return `date:${e.id}`;
  return `field:${e.id}`;
}

/** Items the model decides on: every condition, and every name that has candidates (names without are records). */
export const decidable = (m: Matched): Item[] => m.items.filter((i) => i.source === 'condition' || i.candidates.length);

/** The keys the model may choose for one item: its candidates, then "none". */
export const itemChoices = (item: Item): string[] => [...new Set(item.candidates.map((c) => candidateKey(c.entry))), NONE];

/** The candidate an item's decision names, if it is one of the item's. */
export const chosenCandidate = (item: Item, use: string): Candidate | undefined =>
  item.candidates.find((c) => candidateKey(c.entry) === use);

/** The metric ids the model may choose: close to the whole question, or a candidate of an item (and the previous one). */
export function metricChoices(input: Pick<PickInput, 'matched' | 'previous' | 'reading'>): string[] {
  const units = input.matched.units;
  const summary = input.matched.metrics.map((c) => c.entry.id);
  // Close to the question first; among those, the ones that count what the question counts.
  const ordered = Object.keys(units).length ? [...summary].sort((a, b) => (units[b] ?? 0) - (units[a] ?? 0)) : summary;
  const ids = [
    ...ordered,
    ...input.matched.items.flatMap((i) => i.candidates.filter((c) => c.entry.kind === 'metric').map((c) => c.entry.id)),
    ...(input.reading.followUp === 'change_previous' && input.previous?.form.metric ? [input.previous.form.metric] : []),
  ];
  return [...new Set(ids)].filter((id) => getMetric(id));
}

export function pickJsonSchema(metrics: string[], items: Item[]): Record<string, unknown> {
  const decision = (item: Item): Record<string, unknown> => ({
    type: 'object',
    properties: {
      use: { type: 'string', enum: itemChoices(item) },
      value: { type: 'string' },
      op: { type: 'string', enum: [...FILTER_OPS] },
    },
    required: ['use', 'value', 'op'],
  });
  return {
    type: 'object',
    properties: {
      items: {
        type: 'object',
        properties: Object.fromEntries(items.map((i) => [String(i.n), decision(i)])),
        required: items.map((i) => String(i.n)),
      },
      metric: { type: 'string', enum: ['', ...metrics] },
    },
    required: ['items', 'metric'],
  };
}

export function pickSystemPrompt(): string {
  return `You choose how to count what the user asked, from numbered candidates found for the question. Code computes the number from your choice; you only choose keys.

ITEMS are the things the user said (conditions and names). For EVERY item, choose in "items" the one candidate key that means it:
- "metric:<id>" when that metric itself means the item ("currently in QA" is metric:in_qa_now, "on hold" is metric:on_hold);
- "<field>=<value>" for a filter on that stored value ("role QA" is role=QA, "POC tasks" is taskType=POC);
- "field:<id>" for a filter whose value is written in the question: put it in "value" (a name as written, a project code, a region, a number with op gt/gte/lt/lte for "more than"/"at least"/"less than");
- "date:<id>" when the item only says which date the period is on ("created", "assigned", "completed last month");
- "none" when no candidate means the item. Never pick a candidate that is only similar: code asks the user instead.
op is "eq" unless the item needs another one (an item marked NOT is handled by code).

Then "metric", the metric that counts:
- if an item chose "metric:<id>", the same id;
- else the metric from METRICS that counts the things the question counts (all domains, tasks, people, QA rounds…), so the item filters can apply to it. A metric that counts other things (POCs, escalations…) is wrong even if its name is close. A metric marked BASE counts every row with no rule of its own: it is the one to use when no item is a metric and the question names no rule of its own.

Each metric comes with what it counts and how it differs from the ones that sound alike: choose by what it counts, not by a shared word.`;
}

const short = (s: string, n = 150): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A metric as the model sees it: label, what it counts, and how it differs from the ones that sound alike. */
const metricText = (m: Metric): string => `${m.label}${m.base ? ', BASE' : ''}: ${short(m.description, 140)}${m.distinct ? ` ${m.distinct}` : ''}`;

const cand = (c: Candidate): string => {
  const e = c.entry;
  const key = candidateKey(e);
  if (e.kind === 'metric') { const m = getMetric(e.id); return `${key} (${m ? metricText(m) : e.label})`; }
  if (e.kind === 'value' || e.kind === 'date') return `${key} (${e.label})`;
  return `${key} (${e.label}${e.dimKind ? `, ${e.dimKind}` : ''})`;
};

const itemLine = (i: Item): string =>
  `${i.n}. "${i.text}"${i.said ? ` (user's words: "${i.said}")` : ''}${i.negated ? ' NOT' : ''}${i.nameKind ? ` [${i.nameKind}]` : ''}\n${i.candidates.map((c) => `   - ${cand(c)}`).join('\n')}\n   - none`;

export function pickUserPrompt(input: PickInput & { extraMetrics?: string[] }): string {
  const r = input.reading;
  const lines: string[] = [];
  const ex = examplesBlock(input.examples ?? []);
  if (ex.length) lines.push(...ex, '');
  lines.push(`Question: ${input.question}`, `Summary: ${r.summary || input.question}${r.things ? ` (counts: ${r.things})` : ''}`);
  if (r.followUp === 'change_previous' && input.previous) {
    lines.push(`This changes the previous question "${input.previous.question}", counted as ${JSON.stringify(compactForm(input.previous.form))}. Keep its metric unless the question asks for another one ("" keeps it); its filters are kept by code, so only decide the items below.`);
  }
  lines.push('METRICS');
  for (const id of [...new Set([...metricChoices(input), ...(input.extraMetrics ?? [])])]) {
    const m = getMetric(id);
    if (m) lines.push(`- ${m.id} (counts ${m.unit}): ${metricText(m)}`);
  }
  const items = decidable(input.matched);
  lines.push('ITEMS');
  lines.push(items.length ? items.map(itemLine).join('\n') : '(none: choose only the metric, from the summary)');
  return lines.join('\n');
}

/** The metric ids the pick may choose, with the base metric of what the question counts added (understand + verify). */
export function pickMetrics(input: PickInput, base: string | undefined): string[] {
  const ids = metricChoices(input);
  return base && !ids.includes(base) ? [...ids, base] : ids;
}

export async function pick(cfg: Config, input: PickInput, signal?: AbortSignal, onCall?: OnCall, call: CallOptions = {}, base?: string): Promise<Choice> {
  const messages: Message[] = [
    { role: 'system', content: pickSystemPrompt() },
    { role: 'user', content: pickUserPrompt({ ...input, extraMetrics: base ? [base] : [] }) },
  ];
  const schema = pickJsonSchema(pickMetrics(input, base), decidable(input.matched));
  const options: CallOptions = { ...(cfg.pickModel ? { model: cfg.pickModel } : {}), ...(cfg.pickThink ? { think: true } : {}), ...call };
  const raw = await chatJson(cfg, messages, schema, signal, onCall, 'pick', options);
  const parsed = PickSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`The model's choice did not match the schema: ${parsed.error.message.slice(0, 300)}`);
  return parsed.data;
}

/**
 * The pick made `n` times: the first at temperature 0 (the answer when they agree), the rest sampled. Their agreement
 * says how sure the model is (ask.ts asks the user when they disagree). Sampled picks that fail are left out.
 */
export async function pickMany(cfg: Config, input: PickInput, n: number, signal?: AbortSignal, onCall?: OnCall, base?: string): Promise<Choice[]> {
  const first = await pick(cfg, input, signal, onCall, {}, base);
  if (n <= 1) return [first];
  const rest = await Promise.allSettled(Array.from({ length: n - 1 }, (_, i) =>
    pick(cfg, input, signal, onCall, { temperature: cfg.sampleTemperature, seed: 1000 + i }, base)));
  return [first, ...rest.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))];
}
