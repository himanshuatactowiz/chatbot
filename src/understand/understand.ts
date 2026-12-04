/**
 * Step 3 of understanding: the model picks the metric and the filters, only from the candidates code found for this
 * question (match.ts). The JSON schema is built per question, so the metric and filter fields can only be candidate
 * ids. Every metric or filter says which numbered item of the reading it stands for; verify.ts checks that each item
 * is used exactly once. Grouping, sorting, list/count and the period come from the reading, in code.
 */
import { z } from 'zod';
import type { Config } from '../config.js';
import { chatJson, type Message, type OnCall } from '../llm.js';
import { getMetric } from '../metrics/catalog.js';
import { compactForm, FILTER_OPS, type Form } from './form.js';
import type { Candidate, Item, Matched } from './match.js';
import type { Reading } from './read.js';

export const PickSchema = z.object({
  intent: z.enum(['metric', 'clarify', 'unsupported']).catch('metric'),
  metric: z.string().default(''),
  metricItems: z.array(z.number().int()).default([]),
  filters: z.array(z.object({
    item: z.number().int().catch(0),
    field: z.string(),
    value: z.string().default(''),
    op: z.enum(FILTER_OPS).catch('eq'),
  })).default([]),
  clarification: z.string().default(''),
  options: z.array(z.string()).default([]),
});

export type Choice = z.infer<typeof PickSchema>;

export interface PickInput {
  question: string;
  reading: Reading;
  matched: Matched;
  previous?: { question: string; form: Form } | undefined;
  repair?: { pick: Choice; problem: string } | undefined;
}

/** The metric ids the model may choose: close to the whole question, or a candidate of an item (and the previous one). */
export function metricChoices(input: Pick<PickInput, 'matched' | 'previous' | 'reading'>): string[] {
  const ids = [
    ...input.matched.metrics.map((c) => c.entry.id),
    ...input.matched.items.flatMap((i) => i.candidates.filter((c) => c.entry.kind === 'metric').map((c) => c.entry.id)),
    ...(input.reading.followUp === 'change_previous' && input.previous?.form.metric ? [input.previous.form.metric] : []),
  ];
  return [...new Set(ids)].filter((id) => getMetric(id));
}

/** The filter fields the model may use: the fields of the items' candidates. */
export function fieldChoices(matched: Matched): string[] {
  return [...new Set(matched.items.flatMap((i) => i.candidates.filter((c) => c.entry.kind !== 'metric').map((c) => c.entry.id)))];
}

export function pickJsonSchema(metrics: string[], fields: string[]): Record<string, unknown> {
  const str = { type: 'string' };
  return {
    type: 'object',
    properties: {
      intent: { type: 'string', enum: ['metric', 'clarify', 'unsupported'] },
      metric: { type: 'string', enum: ['', ...metrics] },
      metricItems: { type: 'array', items: { type: 'integer' } },
      filters: {
        type: 'array',
        items: {
          type: 'object',
          properties: { item: { type: 'integer' }, field: { type: 'string', enum: fields.length ? fields : [''] }, value: str, op: { type: 'string', enum: [...FILTER_OPS] } },
          required: ['item', 'field', 'value'],
        },
      },
      clarification: str,
      options: { type: 'array', items: str },
    },
    required: ['intent', 'metric', 'metricItems', 'filters'],
  };
}

export function pickSystemPrompt(): string {
  return `You choose how to count what the user asked, from numbered candidates found for the question. Code computes the number from your choice; you only choose ids.

ITEMS are the things the user said (conditions and names). Each item must be used exactly once:
- by the metric: put the item's number in metricItems when the metric itself means it (a status metric covers "status QA Running", "currently in QA" is the metric in_qa_now);
- or by one filter: {"item": its number, "field", "value", "op"}.

How to fill:
- metric: from METRICS. When an item's candidate is a metric that means the item, use that metric. When no item is a metric, choose the metric that counts the things in the summary (all domains, tasks, people…) and put no number in metricItems.
- filter from a value candidate "field=value": that field and value (yes/no fields: value "yes").
- filter from a field candidate: that field, and the value written in the item (a number with op gt/gte/lt/lte for "more than"/"at least"/"less than", or the text, e.g. region "India").
- a person: the field candidate that matches how the person relates (developer, TL, manager…), value = the name as written.
- a project code: field project, value = the code.
- an item marked NOT: op "ne".
- Choose only what the items say: no filter without an item, no item used twice.
- intent "clarify" with a short question and 2-4 candidate labels as options, only when two candidates fit an item equally well and they count different things. "unsupported" only when nothing fits the question at all.`;
}

const cand = (c: Candidate): string => {
  const e = c.entry;
  if (e.kind === 'metric') return `metric ${e.id} (${e.label})`;
  if (e.kind === 'value') return `filter ${e.id}=${e.value} (${e.label})`;
  return `field ${e.id} (${e.label}${e.dimKind ? `, ${e.dimKind}` : ''})`;
};

const itemLine = (i: Item): string =>
  `${i.n}. "${i.text}"${i.negated ? ' NOT' : ''}${i.nameKind ? ` [${i.nameKind}]` : ''}\n${i.candidates.map((c) => `   - ${cand(c)}`).join('\n') || '   - (no candidate)'}`;

const short = (s: string, n = 150): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function pickUserPrompt(input: PickInput): string {
  const r = input.reading;
  const lines: string[] = [`Question: ${input.question}`, `Summary: ${r.summary || input.question}${r.things ? ` (things: ${r.things})` : ''}`];
  if (r.followUp === 'change_previous' && input.previous) {
    lines.push(`This changes the previous question "${input.previous.question}", counted as ${JSON.stringify(compactForm(input.previous.form))}. Keep its metric unless the question asks for another one; its filters are kept by code, so only write filters for the items below.`);
  }
  lines.push('METRICS');
  for (const id of metricChoices(input)) {
    const m = getMetric(id);
    if (m) lines.push(`- ${m.id}: ${m.label}. ${short(m.description)}`);
  }
  lines.push('ITEMS');
  lines.push(input.matched.items.length ? input.matched.items.map(itemLine).join('\n') : '(none: choose the metric from the summary)');
  if (input.repair) lines.push(`Your choice was ${JSON.stringify(input.repair.pick)} and it has a problem: ${input.repair.problem} Choose again.`);
  return lines.join('\n');
}

export async function pick(cfg: Config, input: PickInput, signal?: AbortSignal, onCall?: OnCall): Promise<Choice> {
  const messages: Message[] = [
    { role: 'system', content: pickSystemPrompt() },
    { role: 'user', content: pickUserPrompt(input) },
  ];
  const schema = pickJsonSchema(metricChoices(input), fieldChoices(input.matched));
  const raw = await chatJson(cfg, messages, schema, signal, onCall, input.repair ? 'repair' : 'pick');
  const parsed = PickSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`The model's choice did not match the schema: ${parsed.error.message.slice(0, 300)}`);
  return parsed.data;
}
