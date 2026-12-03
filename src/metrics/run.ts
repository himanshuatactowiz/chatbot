/** Runs a checked form against MongoDB and returns readable results (ids as names / codes, dates as YYYY-MM-DD). */
import type { Db, Document } from 'mongodb';
import type { Refs } from '../refs.js';
import type { MetricQuery } from '../understand/check.js';
import { buildPipeline, distinctOf } from './build.js';

export interface Totals { rows: number; distinct?: number; measures: Record<string, number> }
export type MetricResult =
  | ({ kind: 'count' } & Totals)
  | { kind: 'groups'; groups: (Totals & { label: string })[] }
  | { kind: 'list'; total: Totals; columns: string[]; rows: Record<string, string>[] };

export interface RunOutput { result: MetricResult; pipelines: Document[][] }

const TIMEOUT_MS = 20_000;

function totals(doc: Document | undefined, q: MetricQuery): Totals {
  const measures: Record<string, number> = {};
  for (const m of q.metric.measures ?? []) measures[m.id] = Number(doc?.[m.id] ?? 0);
  const t: Totals = { rows: Number(doc?.['rows'] ?? 0), measures };
  if (distinctOf(q.metric)) t.distinct = Number(doc?.['distinct'] ?? 0);
  return t;
}

/** A stored value as text: ids -> names / project codes / websites, dates -> YYYY-MM-DD, lists joined. */
export async function readable(v: unknown, refs: Refs): Promise<string> {
  if (v === null || v === undefined || v === '') return '';
  if (Array.isArray(v)) return (await Promise.all(v.map((x) => readable(x, refs)))).filter(Boolean).join(', ');
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (typeof v === 'object' && '_bsontype' in v) return refs.label(v);
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v).trim();
}

/** Flattens nested fields of a projected row ({escalations: {title}} -> "escalations.title"). */
function flatten(doc: Document, prefix = ''): [string, unknown][] {
  return Object.entries(doc).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !('_bsontype' in v)
    ? flatten(v as Document, `${prefix}${k}.`)
    : [[`${prefix}${k}`, v] as [string, unknown]]));
}

export async function runMetric(db: Db, refs: Refs, q: MetricQuery): Promise<RunOutput> {
  const live = await refs.liveClause(q.metric.collection);
  const coll = db.collection(q.metric.collection);
  const run = (p: Document[]): Promise<Document[]> => coll.aggregate(p, { maxTimeMS: TIMEOUT_MS }).toArray();

  if (q.groupBy) {
    const pipeline = buildPipeline(q, live);
    const docs = await run(pipeline);
    const groups = await Promise.all(docs.map(async (d) => ({ label: (await readable(d['_id'], refs)) || '(none)', ...totals(d, q) })));
    return { result: { kind: 'groups', groups }, pipelines: [pipeline] };
  }
  if (q.show === 'list') {
    const countPipeline = buildPipeline({ ...q, show: 'count' }, live);
    const listPipeline = buildPipeline(q, live);
    const [countDocs, listDocs] = await Promise.all([run(countPipeline), run(listPipeline)]);
    const columns: string[] = [];
    const rows: Record<string, string>[] = [];
    for (const d of listDocs) {
      const row: Record<string, string> = {};
      for (const [k, v] of flatten(d)) {
        if (!columns.includes(k)) columns.push(k);
        row[k] = await readable(v, refs);
      }
      rows.push(row);
    }
    return { result: { kind: 'list', total: totals(countDocs[0], q), columns, rows }, pipelines: [countPipeline, listPipeline] };
  }
  const pipeline = buildPipeline(q, live);
  const docs = await run(pipeline);
  return { result: { kind: 'count', ...totals(docs[0], q) }, pipelines: [pipeline] };
}
