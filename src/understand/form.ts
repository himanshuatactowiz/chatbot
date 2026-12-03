/**
 * The form the model fills for every question. It names a metric from the catalog, the dashboard page whose domains
 * it counts in, and the filters, grouping and period to apply. It never contains a query: code builds the query from it (metrics/build.ts).
 */
import { z } from 'zod';
import { DIM_IDS, METRIC_IDS, PAGE_IDS } from '../metrics/catalog.js';
import { ALL_DATE_IDS } from '../metrics/dimensions.js';

export const INTENTS = ['metric', 'record', 'search', 'clarify', 'unsupported'] as const;
export const FILTER_OPS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'exists', 'contains'] as const;
export const HAVING_OPS = ['gt', 'gte', 'lt', 'lte', 'eq', 'ne'] as const;
export const AGG_FNS = ['sum', 'avg', 'min', 'max'] as const;
export const TIME_BUCKETS = ['day', 'week', 'month', 'year'] as const;
export const RECORD_KINDS = ['task', 'domain', 'user', 'poc', 'annotation'] as const;
export const SORT_BY = ['count', 'count_asc', 'rate', 'rate_asc', 'date_desc', 'date_asc'] as const;

export const FormSchema = z.object({
  intent: z.enum(INTENTS),
  metric: z.string().default(''),
  metricQuote: z.string().default(''),
  /** Which dashboard page's domains to count in (metrics/pages.ts); empty = whole system. */
  page: z.string().default(''),
  pageQuote: z.string().default(''),
  filters: z.array(z.object({
    field: z.string(),
    value: z.string(),
    quote: z.string().default(''),
    op: z.enum(FILTER_OPS).default('eq'),
  })).default([]),
  groupBy: z.string().default(''),
  groupByExtra: z.array(z.string()).default([]),
  groupByQuote: z.string().default(''),
  timeBucket: z.enum(['', ...TIME_BUCKETS]).default(''),
  aggregates: z.array(z.object({
    fn: z.enum(AGG_FNS),
    field: z.string(),
    as: z.string().default(''),
    quote: z.string().default(''),
  })).default([]),
  having: z.array(z.object({
    metric: z.string(),
    op: z.enum(HAVING_OPS),
    value: z.number(),
    quote: z.string().default(''),
  })).default([]),
  includeZero: z.boolean().default(false),
  show: z.enum(['count', 'list']).default('count'),
  sortBy: z.enum(['', ...SORT_BY]).default(''),
  limit: z.number().int().min(0).max(500).default(0),
  period: z.string().default(''),
  from: z.string().default(''),
  to: z.string().default(''),
  periodQuote: z.string().default(''),
  dateField: z.string().default(''),
  records: z.array(z.object({ kind: z.enum(RECORD_KINDS), key: z.string(), quote: z.string().default('') })).default([]),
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
      page: oneOf(PAGE_IDS),
      pageQuote: str,
      filters: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string', enum: DIM_IDS },
            value: str,
            quote: str,
            op: { type: 'string', enum: [...FILTER_OPS] },
          },
          required: ['field', 'value', 'quote'],
        },
      },
      groupBy: oneOf(DIM_IDS),
      groupByExtra: { type: 'array', items: { type: 'string', enum: DIM_IDS } },
      groupByQuote: str,
      timeBucket: oneOf(TIME_BUCKETS),
      aggregates: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            fn: { type: 'string', enum: [...AGG_FNS] },
            field: { type: 'string', enum: DIM_IDS },
            as: str,
            quote: str,
          },
          required: ['fn', 'field', 'quote'],
        },
      },
      having: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            metric: str,
            op: { type: 'string', enum: [...HAVING_OPS] },
            value: { type: 'number' },
            quote: str,
          },
          required: ['metric', 'op', 'value', 'quote'],
        },
      },
      includeZero: { type: 'boolean' },
      show: { type: 'string', enum: ['count', 'list'] },
      sortBy: oneOf(SORT_BY),
      limit: { type: 'integer' },
      period: str,
      from: str,
      to: str,
      periodQuote: str,
      dateField: oneOf(ALL_DATE_IDS),
      records: { type: 'array', items: { type: 'object', properties: { kind: { type: 'string', enum: [...RECORD_KINDS] }, key: str, quote: str }, required: ['kind', 'key', 'quote'] } },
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
    if (v === '' || v === 0 || v === false || (Array.isArray(v) && !v.length) || (k === 'show' && v === 'count')) continue;
    if (k === 'filters') {
      out[k] = f.filters.map((x) => (x.op === 'eq' ? { field: x.field, value: x.value, quote: x.quote } : x));
      continue;
    }
    out[k] = v;
  }
  return out;
}
