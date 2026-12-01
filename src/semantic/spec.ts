/**
 * The query spec: the ONLY thing the model writes. It names entities, fields, values, segments and metrics from
 * the semantic layer; the compiler (compile.ts) validates it and builds the Mongo query. The model never writes
 * Mongo operators, so it cannot run anything unsafe, and every spec can be explained back to the user.
 */
import { z } from 'zod';
import { ENTITY_NAMES } from './model.js';

const Scalar = z.union([z.string(), z.number(), z.boolean()]);

export const SpecFilterSchema = z.object({
  field: z.string().describe('field of the entity, or "<link>.<field>" for a linked entity (e.g. task.department, domains.status)'),
  op: z.enum(['eq', 'ne', 'in', 'nin', 'contains', 'gt', 'gte', 'lt', 'lte', 'between', 'exists']),
  value: z.union([Scalar, z.array(Scalar)]).optional().describe('people by name; dates as tokens like last_month, 2026-05, today; between = [from, to]'),
});
export type SpecFilter = z.infer<typeof SpecFilterSchema>;

export const QuerySpecSchema = z.object({
  entity: z.enum(ENTITY_NAMES),
  mode: z.enum(['count', 'list', 'group', 'value']).describe('count = how many; list = show records; group = per/by/top; value = one sum/avg/min/max/metric'),
  filters: z.array(SpecFilterSchema).default([]),
  segments: z.array(z.string()).default([]).describe('named business filters, e.g. overdue, under_development, delayed_ever, open_task'),
  groupBy: z.array(z.object({ field: z.string(), bucket: z.enum(['day', 'month', 'year']).optional() })).max(2).default([]),
  measure: z.object({
    op: z.enum(['count', 'count_distinct', 'sum', 'avg', 'min', 'max', 'metric']),
    field: z.string().optional().describe('numeric field for sum/avg/min/max; field for count_distinct'),
    metric: z.string().optional().describe('metric name when op = metric, e.g. qa_pass_rate'),
  }).optional(),
  having: z.object({ op: z.enum(['gt', 'gte', 'lt', 'lte', 'eq']), value: z.number() }).optional().describe('keep only groups whose measure passes this'),
  fields: z.array(z.string()).max(8).default([]).describe('columns for mode=list'),
  sort: z.object({ by: z.string().describe('"value" (the measure) or a field'), dir: z.enum(['asc', 'desc']) }).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type QuerySpec = z.infer<typeof QuerySpecSchema>;

/** What the understand step returns: a query, or another way to answer. */
export const PlanSchema = z.object({
  kind: z.enum(['query', 'person', 'hierarchy', 'kpi', 'text_lookup', 'explain', 'clarify', 'out_of_scope']).describe(
    'query = numbers/lists from the data; person = everything about one person; hierarchy = who reports to whom; kpi = monthly team-lead targets vs actual; text_lookup = descriptions/explanations/permissions; explain = the user asks about or disputes an earlier answer of this conversation (why, how it was counted, it differs from the dashboard/another number); clarify = the question is ambiguous; out_of_scope = not about this data'),
  spec: QuerySpecSchema.optional(),
  person: z.string().optional().describe('for person/hierarchy: the name as the user wrote it'),
  month: z.string().optional().describe('for kpi: YYYY-MM'),
  clarification: z.string().optional().describe('for clarify: the question to ask the user'),
  options: z.array(z.string()).optional(),
});
export type Plan = z.infer<typeof PlanSchema>;
