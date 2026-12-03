/**
 * The plan: the ONLY thing the planner model writes. It picks a route and, for data questions, writes 1-3 MongoDB
 * aggregation pipelines (with macros) that the code validates, secures and runs read-only (src/query/*).
 * Nothing is predefined per question type: counts, lists, rankings, KPIs, rates, comparisons and "why is this number
 * different" diagnostics are all just pipelines.
 */
import { z } from 'zod';
import { COLLECTIONS } from '../query/schema.js';

export const QuerySchema = z.object({
  purpose: z.string().min(1).max(240).describe('one plain sentence: what this query counts or lists (shown to the user as "Interpreted as")'),
  collection: z.enum(COLLECTIONS as [string, ...string[]]),
  pipeline: z.array(z.record(z.string(), z.unknown())).min(1).max(15).describe('MongoDB aggregation stages, each like {"$match": {...}}'),
});
export type Query = z.infer<typeof QuerySchema>;

export const PlanSchema = z.object({
  route: z.enum(['data', 'record', 'rag', 'clarify', 'out_of_scope']).describe(
    'data = answer from the records with queries (counts, lists, rankings, KPIs, rates, people, reporting lines, why a number is what it is); record = details of specific named things (a project code, a website, a person): their fields, people, dates, status - give entities, no queries; rag = describe/explain the text of specific records (what a project is about, POC details, permissions); clarify = cannot be understood; out_of_scope = not about this data'),
  queries: z.array(QuerySchema).max(3).default([]),
  present: z.object({
    kind: z.enum(['auto', 'number', 'table', 'chart', 'text']).default('auto'),
    title: z.string().max(120).optional(),
  }).optional(),
  entities: z.array(z.object({
    kind: z.enum(['task', 'domain', 'user']),
    key: z.string().min(1).max(300).describe('project code (RD-655), website URL as written, or person name'),
  })).max(3).optional().describe('for record: the named tasks / websites / people'),
  search: z.string().max(300).optional().describe('for rag: the standalone search text (follow-ups resolved), e.g. "POC projects for E-Commerce"'),
  termsNotUsed: z.array(z.object({ term: z.string(), reason: z.string() })).default([]).describe('recognised values deliberately not used as conditions, with the reason'),
  clarification: z.string().optional().describe('for clarify: the question to ask'),
  options: z.array(z.string()).optional(),
});
export type Plan = z.infer<typeof PlanSchema>;
