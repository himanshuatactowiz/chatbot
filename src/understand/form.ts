/**
 * The form every data question becomes: a metric from the catalog and the filters, grouping and period to apply. The
 * model picks the metric and filters (understand.ts); code sets the rest from the reading (verify.ts). It never
 * contains a query: code builds the query from it (metrics/build.ts).
 */
import { z } from 'zod';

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
  filters: z.array(z.object({
    field: z.string(),
    value: z.string(),
    op: z.enum(FILTER_OPS).default('eq'),
  })).default([]),
  groupBy: z.string().default(''),
  groupByExtra: z.array(z.string()).default([]),
  timeBucket: z.enum(['', ...TIME_BUCKETS]).default(''),
  aggregates: z.array(z.object({
    fn: z.enum(AGG_FNS),
    field: z.string(),
    as: z.string().default(''),
  })).default([]),
  having: z.array(z.object({
    metric: z.string(),
    op: z.enum(HAVING_OPS),
    value: z.number(),
  })).default([]),
  includeZero: z.boolean().default(false),
  show: z.enum(['count', 'list']).default('count'),
  sortBy: z.enum(['', ...SORT_BY]).default(''),
  limit: z.number().int().min(0).max(500).default(0),
  period: z.string().default(''),
  from: z.string().default(''),
  to: z.string().default(''),
  dateField: z.string().default(''),
  records: z.array(z.object({ kind: z.enum(RECORD_KINDS), key: z.string() })).default([]),
  clarification: z.string().default(''),
  options: z.array(z.string()).default([]),
});

export type Form = z.infer<typeof FormSchema>;

export const emptyForm = (intent: Form['intent'] = 'metric'): Form => FormSchema.parse({ intent });

/** The form with empty fields left out (for prompts, logs and tests). */
export function compactForm(f: Form): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(f)) {
    if (v === '' || v === 0 || v === false || (Array.isArray(v) && !v.length) || (k === 'show' && v === 'count')) continue;
    if (k === 'filters') {
      out[k] = f.filters.map((x) => (x.op === 'eq' ? { field: x.field, value: x.value } : x));
      continue;
    }
    out[k] = v;
  }
  return out;
}
