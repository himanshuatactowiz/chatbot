/**
 * Runs validated, expanded pipelines read-only.
 *
 * Every pipeline (and every $lookup sub-pipeline) is rewritten to start with
 *   1. the live-record rule: records of deleted tasks are excluded (engine.liveClause), as on the dashboard;
 *   2. a $project of the allow-listed fields, so sensitive fields don't exist for the rest of the pipeline.
 * $graphLookup results (users) are mapped down to allow-listed user fields. Output is capped (MAX_ROWS) and
 * ids/dates in the result are turned into names / YYYY-MM-DD so the answer is readable without lookups.
 */
import type { Db, Document } from 'mongodb';
import { ObjectId } from 'mongodb';
import type { QueryEngine } from '../analytics/engine.js';
import { PROJECTIONS, type CollectionName } from '../db/projections.js';
import { sha256 } from '../util.js';
import { expand, type ExpandContext } from './expand.js';
import { ENTITY_OF, projectStage } from './schema.js';
import { validateQuery, type ModelQuery } from './validate.js';

export const MAX_ROWS = 200;
const MAX_TIME_MS = 20_000;
const CACHE_TTL_MS = 60_000;

export type Cell = string | number | boolean | null | Cell[] | { [k: string]: Cell };
export type Row = Record<string, Cell>;

export interface QueryRun {
  purpose: string;
  collection: string;
  /** As the model wrote it (shown under "Query used"). */
  pipeline: Document[];
  rows?: Row[];
  /** More than MAX_ROWS results existed. */
  truncated?: boolean;
  /** Name of the grouping key when the result is grouped ("developers"), from the last $group. */
  groupKey?: string;
  /** The pipeline ends with $count (an empty result means 0). */
  countName?: string;
  error?: string;
  notes: string[];
  ms?: number;
  cached?: boolean;
}

export interface Prepared { query: ModelQuery & { collection: CollectionName }; pipeline: Document[]; ctx: ExpandContext; notes: string[] }

export class QueryExecutor {
  private readonly cache = new Map<string, { at: number; rows: Document[] }>();

  constructor(private readonly engine: QueryEngine, private readonly db: Db) {
    engine.onClear(() => this.cache.clear());
  }

  /** Validate -> expand macros -> secure rewrite. Throws ToolInputError / ClarifyError with a repair message. */
  async prepare(q: ModelQuery, now = new Date()): Promise<Prepared> {
    const { query, notes } = await validateQuery(q, this.engine);
    const ctx: ExpandContext = { engine: this.engine, now, notes: [], periods: [], people: [], codes: [], segments: [] };
    const expanded = await expand(query.pipeline, ctx) as Document[];
    const pipeline = await this.secure(expanded, query.collection);
    const last = query.pipeline[query.pipeline.length - 1] ?? {};
    if (!('$count' in last)) pipeline.push({ $limit: MAX_ROWS + 1 });
    return { query, pipeline, ctx, notes: [...notes, ...ctx.notes] };
  }

  async run(p: Prepared): Promise<QueryRun> {
    const t = performance.now();
    const key = sha256(`${p.query.collection}|${JSON.stringify(p.pipeline)}`);
    const hit = this.cache.get(key);
    let docs: Document[];
    let cached = false;
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) { docs = hit.rows; cached = true; }
    else {
      docs = await this.db.collection(p.query.collection).aggregate(p.pipeline, { maxTimeMS: MAX_TIME_MS, allowDiskUse: false }).toArray();
      this.cache.set(key, { at: Date.now(), rows: docs });
      if (this.cache.size > 300) this.cache.delete(this.cache.keys().next().value as string);
    }
    const truncated = docs.length > MAX_ROWS;
    const rows = await Promise.all(docs.slice(0, MAX_ROWS).map((d) => this.readable(d) as Promise<Row>));
    const last = p.query.pipeline[p.query.pipeline.length - 1] ?? {};
    const groupStage = [...p.query.pipeline].reverse().find((s) => '$group' in s)?.['$group'] as Document | undefined;
    const gid = groupStage?.['_id'];
    return {
      purpose: p.query.purpose, collection: p.query.collection, pipeline: p.query.pipeline, rows, truncated,
      ...(typeof gid === 'string' && gid.startsWith('$') ? { groupKey: gid.slice(1).split('.').pop() as string } : {}),
      ...('$count' in last ? { countName: String(last['$count']) } : {}),
      notes: p.notes, ms: Math.round(performance.now() - t), cached,
    };
  }

  // ------------------------------------------------------------------ security rewrite

  private async liveMatch(c: CollectionName): Promise<Document[]> {
    const e = ENTITY_OF[c];
    const clause = e ? await this.engine.liveClause(e) : undefined;
    return clause ? [{ $match: clause }] : [];
  }

  private async secure(stages: Document[], coll: CollectionName): Promise<Document[]> {
    return [...(await this.liveMatch(coll)), projectStage(coll), ...(await this.secureStages(stages))];
  }

  private async secureStages(stages: Document[]): Promise<Document[]> {
    const out: Document[] = [];
    for (const s of stages) {
      const op = Object.keys(s)[0] as string;
      const body = s[op] as Document;
      if (op === '$lookup') {
        const from = body['from'] as CollectionName;
        const inner = Array.isArray(body['pipeline']) ? await this.secureStages(body['pipeline'] as Document[]) : [];
        out.push({ $lookup: { ...body, pipeline: [...(await this.liveMatch(from)), projectStage(from), ...inner] } });
      } else if (op === '$graphLookup') {
        out.push(s);
        const as = String(body['as']);
        const fields = Object.fromEntries(['_id', ...Object.keys(PROJECTIONS.users)].map((f) => [f.replace(/\./g, '_'), `$$u.${f}`]));
        if (typeof body['depthField'] === 'string') fields[body['depthField']] = `$$u.${body['depthField']}`;
        out.push({ $addFields: { [as]: { $map: { input: `$${as}`, as: 'u', in: fields } } } });
      } else if (op === '$facet') {
        const facets: Document = {};
        for (const [k, sub] of Object.entries(body)) facets[k] = await this.secureStages(sub as Document[]);
        out.push({ $facet: facets });
      } else out.push(s);
    }
    return out;
  }

  // ------------------------------------------------------------------ readable output

  private async readable(v: unknown): Promise<Cell> {
    if (v === null || v === undefined) return null;
    if (v instanceof ObjectId) return this.engine.idLabel(v);
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
    if (Array.isArray(v)) return Promise.all(v.map((x) => this.readable(x)));
    if (typeof v === 'object') {
      if ('_bsontype' in v) return String(v);
      const o: Record<string, Cell> = {};
      for (const [k, x] of Object.entries(v as Document)) o[k] = await this.readable(x);
      return o;
    }
    if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
    return v as Cell;
  }
}
