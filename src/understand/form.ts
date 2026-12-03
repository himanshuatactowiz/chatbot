/**
 * The form the model fills for every question. It names a metric from the catalog and the filters, grouping and
 * period to apply. It never contains a query: code builds the query from it (metrics/build.ts).
 */
import { z } from 'zod';
import { DIM_IDS, METRIC_IDS } from '../metrics/catalog.js';
import { ALL_DATE_IDS } from '../metrics/dimensions.js';

export const INTENTS = ['metric', 'record', 'search', 'clarify', 'unsupported'] as const;

export const FormSchema = z.object({
  intent: z.enum(INTENTS),
  metric: z.string().default(''),
  metricQuote: z.string().default(''),
  filters: z.array(z.object({ field: z.string(), value: z.string(), quote: z.string().default('') })).default([]),
  groupBy: z.string().default(''),
  groupByQuote: z.string().default(''),
  show: z.enum(['count', 'list']).default('count'),
  limit: z.number().int().min(0).max(500).default(0),
  period: z.string().default(''),
  from: z.string().default(''),
  to: z.string().default(''),
  periodQuote: z.string().default(''),
  dateField: z.string().default(''),
  records: z.array(z.object({ kind: z.enum(['task', 'domain', 'user']), key: z.string(), quote: z.string().default('') })).default([]),
  clarification: z.string().default(''),
  options: z.array(z.string()).default([]),
});

export type Form = z.infer<typeof FormSchema>;

export const emptyForm = (intent: Form['intent'] = 'metric'): Form => FormSchema.parse({ intent });

/**
 * JSON schema for Ollama's structured output. metric, filter fields, groupBy and dateField are enums built from the
 * catalog, so the model cannot write a metric or field that does not exist.
 */
export function formJsonSchema(): Record<string, unknown> {
  const str = { type: 'string' };
  const oneOf = (values: readonly string[]): Record<string, unknown> => ({ type: 'string', enum: ['', ...values] });
  return {
    type: 'object',
    properties: {
      intent: { type: 'string', enum: [...INTENTS] },
      metric: oneOf(METRIC_IDS),
      metricQuote: str,
      filters: { type: 'array', items: { type: 'object', properties: { field: { type: 'string', enum: DIM_IDS }, value: str, quote: str }, required: ['field', 'value', 'quote'] } },
      groupBy: oneOf(DIM_IDS),
      groupByQuote: str,
      show: { type: 'string', enum: ['count', 'list'] },
      limit: { type: 'integer' },
      period: str,
      from: str,
      to: str,
      periodQuote: str,
      dateField: oneOf(ALL_DATE_IDS),
      records: { type: 'array', items: { type: 'object', properties: { kind: { type: 'string', enum: ['task', 'domain', 'user'] }, key: str, quote: str }, required: ['kind', 'key', 'quote'] } },
      clarification: str,
      options: { type: 'array', items: str },
    },
    // Only intent is required: a required field gets filled even when the question doesn't ask for it (a small
    // model then invents a period or a grouping). Missing fields take their defaults.
    required: ['intent'],
  };
}

/** The form with empty fields left out (for prompts, logs and tests). */
export function compactForm(f: Form): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(f)) {
    if (v === '' || v === 0 || (Array.isArray(v) && !v.length) || (k === 'show' && v === 'count')) continue;
    out[k] = v;
  }
  return out;
}
