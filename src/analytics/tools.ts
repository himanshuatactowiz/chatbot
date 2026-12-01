import type { Db, Document, ObjectId } from 'mongodb';
import { z } from 'zod';
import { EntitySchema, FILTER_HINT, FilterSchema, QueryEngine, ToolInputError, normalizeArgs } from './engine.js';
import { arr, str } from '../util.js';

export type ToolOutput = Record<string, unknown>;
export interface ToolContext { engine: QueryEngine; db: Db }

export interface AnalyticsTool {
  name: string;
  description: string;
  schema: z.ZodType;
  /** Validates `args` with the schema, then runs. Throws ToolInputError for bad input. */
  execute(args: unknown, ctx: ToolContext): Promise<ToolOutput>;
}

function defineTool<S extends z.ZodType>(def: {
  name: string; description: string; schema: S;
  run: (args: z.output<S>, ctx: ToolContext) => Promise<ToolOutput>;
}): AnalyticsTool {
  return {
    name: def.name,
    description: def.description,
    schema: def.schema,
    async execute(args, ctx) {
      const parsed = def.schema.safeParse(clampNumbers(def.schema, dropEmptyOptionals(def.schema, normalizeArgs(args ?? {}))));
      if (!parsed.success) throw new ToolInputError(`Invalid arguments for ${def.name}: ${z.prettifyError(parsed.error)} ${FILTER_HINT}`);
      return def.run(parsed.data as z.output<S>, ctx);
    },
  };
}

/** Placeholder values small models put in arguments they were not asked to fill. */
const PLACEHOLDER = new Set(['', 'null', 'none', 'nil', 'undefined', 'n/a', 'na', 'any', 'all', '*']);

/**
 * Small models fill EVERY argument they see, using "" / null / "all" for the ones the question doesn't mention
 * (e.g. qa_pass_rate {fromDate: "", toDate: ""}). For optional arguments that means "not given", so drop them
 * instead of failing validation and burning the repair rounds on the same mistake.
 */
function dropEmptyOptionals(schema: z.ZodType, args: unknown): unknown {
  if (!(schema instanceof z.ZodObject) || typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  const out = { ...(args as Record<string, unknown>) };
  for (const [key, field] of Object.entries(schema.shape as Record<string, z.ZodType>)) {
    if (!(field instanceof z.ZodOptional || field instanceof z.ZodDefault)) continue;
    const v = out[key];
    if (v === null || (typeof v === 'string' && PLACEHOLDER.has(v.trim().toLowerCase()))) delete out[key];
  }
  return out;
}

/**
 * Out-of-range numbers (e.g. limit 100 where the max is 50) are clamped instead of rejected:
 * a rejection costs a whole repair round and small models rarely fix it.
 */
function clampNumbers(schema: z.ZodType, args: unknown): unknown {
  if (!(schema instanceof z.ZodObject) || typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  const out = { ...(args as Record<string, unknown>) };
  for (const [key, field] of Object.entries(schema.shape as Record<string, z.ZodType>)) {
    let inner: z.ZodType = field;
    while (inner instanceof z.ZodOptional || inner instanceof z.ZodDefault) inner = inner.unwrap() as z.ZodType;
    if (!(inner instanceof z.ZodNumber)) continue;
    let v = out[key];
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) v = Number(v);
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    let n: number = inner.format === 'safeint' ? Math.round(v) : v;
    if (inner.maxValue !== null && n > inner.maxValue) n = inner.maxValue;
    if (inner.minValue !== null && n < inner.minValue) n = inner.minValue;
    out[key] = n;
  }
  return out;
}

const Filters = z.array(FilterSchema).default([]).describe('Conditions that ALL must hold');
const MonthStr = z.string().regex(/^\d{4}-\d{2}$/, 'use YYYY-MM');
const Bucket = z.enum(['day', 'month', 'year']);
const monthRange = (m: string): { gte: Date; lt: Date } => {
  const [y, mo] = m.split('-').map(Number) as [number, number];
  return { gte: new Date(Date.UTC(y, mo - 1, 1)), lt: new Date(Date.UTC(y, mo, 1)) };
};

export const TOOLS: AnalyticsTool[] = [
  defineTool({
    name: 'count',
    description: 'Exact number of records matching filters ("how many"). Tasks may be filtered by domain fields (status, Region…): counts tasks having such domains.',
    schema: z.object({ entity: EntitySchema, filters: Filters }),
    run: async (a, { engine }) => {
      const r = await engine.count(a.entity, a.filters);
      return { entity: a.entity, count: r.count, ...(r.matchingDomains !== undefined ? { matchingDomains: r.matchingDomains } : {}), filtersApplied: r.applied };
    },
  }),
  defineTool({
    name: 'group_count',
    description: 'Exact counts grouped by one field (e.g. domains by status, tasks per month, domains per developer, users by role). Optional numeric metric per group (sum/avg/min/max).',
    schema: z.object({
      entity: EntitySchema,
      groupBy: z.string().describe('Catalog field to group by'),
      bucket: Bucket.optional().describe('For date fields: day | month | year (default month)'),
      filters: Filters,
      metricField: z.string().optional().describe('Numeric field to aggregate per group'),
      metricOp: z.enum(['sum', 'avg', 'min', 'max']).optional(),
      limit: z.number().int().min(1).max(200).optional(),
      order: z.enum(['asc', 'desc']).optional(),
    }),
    run: async (a, { engine }) => {
      const metric = a.metricField ? { field: a.metricField, op: a.metricOp ?? 'sum' } : undefined;
      const r = await engine.groupCount(a.entity, { field: a.groupBy, bucket: a.bucket }, a.filters, { metric, limit: a.limit, order: a.order });
      return { entity: a.entity, groupBy: a.groupBy, groups: r.rows, matchedDocuments: r.matchedDocuments, ...(r.note ? { note: r.note } : {}), filtersApplied: r.applied };
    },
  }),
  defineTool({
    name: 'list_records',
    description: 'Exact list of records (max 50) matching filters, returning chosen fields. Use for "list/show all ...".',
    schema: z.object({
      entity: EntitySchema,
      filters: Filters,
      fields: z.array(z.string()).min(1).max(8),
      limit: z.number().int().min(1).max(50).default(20),
      sortBy: z.string().optional(),
      direction: z.enum(['asc', 'desc']).default('desc'),
    }),
    run: async (a, { engine }) => {
      const r = await engine.list(a.entity, a.filters, a.fields, a.limit, a.sortBy ? { field: a.sortBy, direction: a.direction } : undefined);
      return { entity: r.entity, totalMatching: r.total, ...(r.distinctTasks !== undefined ? { distinctTasks: r.distinctTasks } : {}), returned: r.rows.length, rows: r.rows, ...(r.note ? { note: r.note } : {}), filtersApplied: r.applied };
    },
  }),
  defineTool({
    name: 'stat',
    description: 'sum/avg/min/max of one numeric field (e.g. average QA time in ms, total proxy credit) over matching records.',
    schema: z.object({ entity: EntitySchema, field: z.string(), op: z.enum(['sum', 'avg', 'min', 'max']), filters: Filters }),
    run: async (a, { engine }) => {
      const r = await engine.stat(a.entity, a.field, a.op, a.filters);
      return { entity: r.entity, field: a.field, op: a.op, value: r.value, recordsConsidered: r.n, filtersApplied: r.applied };
    },
  }),

  defineTool({
    name: 'person_overview',
    description: 'Everything about a person by (partial) name: role, department, who they report to, and their tasks/domains/QA work in every capacity (developer, team lead, manager, task creator, QA). Use for "tasks for <name>", "what does <name> work on".',
    schema: z.object({ person: z.string().describe('Full or partial name'), listLimit: z.number().int().min(1).max(30).default(10) }),
    run: async (a, { engine, db }) => {
      const people = await engine.findUsers(a.person);
      const out: ToolOutput[] = [];
      for (const p of people.slice(0, 3)) {
        const me = await db.collection('users').findOne({ _id: p.id }, { projection: { role: 1, department: 1, designation: 1, isActive: 1, reportingTo: 1 } });
        const roles: [string, string, ObjectId | { $in: ObjectId[] }][] = [
          ['asDeveloper', 'assignedTo', p.id], ['asTeamLead', 'assignedToTL', p.id], ['asManager', 'assignedToManager', p.id], ['createdBy', 'assignedBy', p.id],
        ];
        const tasks: Record<string, unknown> = {};
        for (const [label, field, id] of roles) {
          const filter = { [field]: id };
          const n = await db.collection('tasks').countDocuments(filter);
          const sample = n ? await db.collection('tasks').find(filter, { projection: { projectCode: 1, title: 1 } }).sort({ createdAt: -1 }).limit(a.listLimit).toArray() : [];
          tasks[label] = { count: n, recent: sample.map((t) => `${str(t['projectCode'])}: ${str(t['title'])}`) };
        }
        // Live records only: domains/QA of deleted tasks are not counted (same rule as every other query).
        const domByStatus = await db.collection('domains').aggregate([{ $match: await engine.live('domains', { developers: p.id }) }, { $group: { _id: '$status', n: { $sum: 1 } } }]).toArray();
        out.push({
          person: p.name, role: str(me?.['role']), department: str(me?.['department']), designation: str(me?.['designation']), active: me?.['isActive'] === true,
          reportsTo: await Promise.all(arr(me?.['reportingTo']).map((x) => engine.userName(x))),
          tasks,
          domainsAsDeveloper: { total: domByStatus.reduce((t, r) => t + (r['n'] as number), 0), byStatus: Object.fromEntries(domByStatus.map((r) => [String(r['_id']), r['n']])) },
          qa: { submittedToQa: await db.collection('qadatas').countDocuments(await engine.live('qa', { submittedBy: p.id })), assignedAsQaReviewer: await db.collection('qadatas').countDocuments(await engine.live('qa', { assignedTo: p.id })) },
        });
      }
      return { matches: out };
    },
  }),
  defineTool({
    name: 'team_hierarchy',
    description: 'Who reports to a person (direct and indirect, up to 3 levels) and who that person reports to.',
    schema: z.object({ person: z.string().describe('Full or partial name') }),
    run: async (a, { engine, db }) => {
      const people = await engine.findUsers(a.person);
      const out: ToolOutput[] = [];
      for (const p of people.slice(0, 3)) {
        const me = await db.collection('users').findOne({ _id: p.id }, { projection: { name: 1, role: 1, reportingTo: 1, department: 1 } });
        const levels: { level: number; people: string[] }[] = [];
        let frontier: ObjectId[] = [p.id];
        const seen = new Set<string>([p.id.toHexString()]);
        for (let level = 1; level <= 3 && frontier.length; level++) {
          const rows = await db.collection('users').find({ reportingTo: { $in: frontier }, isActive: true }, { projection: { name: 1, role: 1 } }).toArray();
          const fresh = rows.filter((r) => !seen.has((r['_id'] as ObjectId).toHexString()));
          fresh.forEach((r) => seen.add((r['_id'] as ObjectId).toHexString()));
          if (fresh.length) levels.push({ level, people: fresh.map((r) => `${str(r['name'])} (${str(r['role'])})`) });
          frontier = fresh.map((r) => r['_id'] as ObjectId);
        }
        out.push({
          person: p.name, role: str(me?.['role']), department: str(me?.['department']),
          reportsTo: await Promise.all(arr(me?.['reportingTo']).map((x) => engine.userName(x))),
          activeReports: levels.map((l) => ({ level: l.level === 1 ? 'direct' : `indirect level ${l.level}`, count: l.people.length, people: l.people.slice(0, 40) })),
        });
      }
      return { matches: out };
    },
  }),
  defineTool({
    name: 'kpi_target_progress',
    description: 'Monthly task targets set per TL/ATL (teamkpitargets) compared with tasks assigned to them that month and tasks completed that month.',
    schema: z.object({ month: MonthStr.optional().describe('Defaults to the latest month with targets') }),
    run: async (a, { engine, db }) => {
      const doc = a.month ? await db.collection('teamkpitargets').findOne({ month: a.month }) : (await db.collection('teamkpitargets').find().sort({ month: -1 }).limit(1).toArray())[0];
      if (!doc) throw new ToolInputError(`No KPI targets found${a.month ? ` for ${a.month}` : ''}.`);
      const month = String(doc['month']); const range = monthRange(month);
      const rows = await Promise.all(arr(doc['targets']).map(async (t) => {
        const tr = t as Document; const uid = tr['userId'] as ObjectId;
        const assigned = await db.collection('tasks').countDocuments({ assignedToTL: uid, taskAssignedDate: { $gte: range.gte, $lt: range.lt } });
        const completed = await db.collection('tasks').countDocuments({ assignedToTL: uid, completeDate: { $gte: range.gte, $lt: range.lt } });
        return { person: await engine.userName(uid), target: tr['taskTarget'], tasksAssignedInMonth: assigned, tasksCompletedInMonth: completed };
      }));
      return { month, rows };
    },
  }),
];

export const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
