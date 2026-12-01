/**
 * Compiler: validates a query spec against the semantic layer and runs it on Mongo, read-only.
 *
 * Safety: the model only supplies names and values. Every stage below is generated here from an allowlist
 * ($match, $lookup, $unwind, $group, $sort, $limit, $facet, $project); there is no way for a spec to reach
 * $where/$out/$merge or a field outside the catalog (passwords, credentials, file paths are not in it).
 *
 * Errors are ToolInputError with a repair message for the model ("Unknown field X. Fields: …"); ambiguous people
 * or values raise ClarifyError (ask the user).
 */
import type { Db, Document, ObjectId } from 'mongodb';
import { ToolInputError, type Filter, type QueryEngine } from '../analytics/engine.js';
import { date as ymdOf } from '../util.js';
import { describePeriod, resolvePeriod } from './dates.js';
import { ENTITIES, METRICS, SEGMENTS, collectionOf, type EntityName, type FieldDef, type Relation } from './model.js';
import type { QuerySpec, SpecFilter } from './spec.js';

const MAX_TIME_MS = 20_000;

/** Where a field name in a spec points: a field of this entity, or a field reached through links. */
interface Resolved { entity: EntityName; name: string; def: FieldDef; via: { name: string; rel: Relation }[] }

export interface SpecResult {
  mode: QuerySpec['mode'];
  entity: EntityName;
  count?: number;
  /** list: matching records in total; group: number of groups in total */
  total?: number;
  rows?: Record<string, unknown>[];
  groups?: { key: string; keys: string[]; value: number | null; count: number }[];
  value?: number | null;
  measureLabel?: string;
  /** Human-readable conditions actually applied. */
  applied: string[];
  /** One sentence: how the question was understood. */
  interpretation: string;
}

export class SpecCompiler {
  constructor(private readonly engine: QueryEngine, private readonly db: Db) {}

  private coll(e: EntityName) { return this.db.collection(collectionOf(e)); }

  // ---------------------------------------------------------------- field resolution
  resolve(entity: EntityName, path: string, via: Resolved['via'] = []): Resolved {
    const [head, ...rest] = path.split('.');
    const rels = ENTITIES[entity].relations;
    const relName = Object.keys(rels).find((r) => r.toLowerCase() === (head ?? '').toLowerCase());
    if (relName && rest.length) {
      const rel = rels[relName] as Relation;
      return this.resolve(rel.entity, rest.join('.'), [...via, { name: relName, rel }]);
    }
    try {
      const { name, def } = this.engine.field(entity, path);
      return { entity, name, def, via };
    } catch (e) {
      // A field of a directly linked entity named without its link ("department" on domains): follow the only link that has it.
      if (via.length === 0) {
        const hits = Object.entries(rels).flatMap(([r, rel]) => { try { return [{ r, rel, f: this.engine.field(rel.entity, path) }]; } catch { return []; } });
        if (hits.length === 1) { const h = hits[0] as (typeof hits)[number]; return { entity: h.rel.entity, name: h.f.name, def: h.f.def, via: [{ name: h.r, rel: h.rel }] }; }
      }
      const links = Object.entries(rels).map(([r, rel]) => `${r}.<${rel.entity} field>`);
      throw new ToolInputError(`${(e as Error).message}${links.length ? ` Linked: ${links.join(', ')}.` : ''}`);
    }
  }

  // ---------------------------------------------------------------- filters -> $match
  /** Turns spec filters/segments into a Mongo match for `entity`, following links with id sub-queries. */
  async buildMatch(entity: EntityName, filters: SpecFilter[], segments: string[], now: Date): Promise<{ match: Document; applied: string[] }> {
    const clauses: Document[] = [];
    const applied: string[] = [];
    const own: Filter[] = [];
    const byLink = new Map<string, { rel: Relation; filters: SpecFilter[] }>();

    for (const f of filters) {
      const r = this.resolve(entity, f.field);
      if (r.via.length) {
        const first = r.via[0] as Resolved['via'][number];
        const restPath = [...r.via.slice(1).map((v) => v.name), r.name].join('.');
        const g = byLink.get(first.name) ?? { rel: first.rel, filters: [] };
        g.filters.push({ ...f, field: restPath });
        byLink.set(first.name, g);
        continue;
      }
      own.push(...this.toEngineFilters(r, f, now, applied));
    }
    if (own.length) {
      const m = await this.engine.buildMatch(entity, own, { cross: false });
      if (Object.keys(m.match).length) clauses.push(m.match);
      // Date ranges were already described in words by toEngineFilters; drop the raw timestamp copies.
      applied.push(...m.applied.filter((a) => !/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(a)));
    } else {
      // Orphaned records (parent deleted) are left out; engine.buildMatch already does this when it runs.
      const live = await this.engine.liveClause(entity);
      if (live) clauses.push(live);
    }
    for (const [name, g] of byLink) {
      const sub = await this.buildMatch(g.rel.entity, g.filters, [], now);
      clauses.push(await this.linkClause(g.rel, sub.match));
      applied.push(...sub.applied.map((a) => `${name}.${a}`));
    }
    for (const s of segments) {
      const seg = SEGMENTS[s];
      if (!seg) throw new ToolInputError(`Unknown segment "${s}". Segments: ${Object.keys(SEGMENTS).join(', ')}`);
      if (seg.entity === entity) { clauses.push(seg.match(now)); applied.push(seg.description); continue; }
      const link = Object.entries(ENTITIES[entity].relations).find(([, rel]) => rel.entity === seg.entity);
      if (!link) throw new ToolInputError(`Segment "${s}" is about ${seg.entity}, which ${entity} is not linked to. Use entity "${seg.entity}".`);
      clauses.push(await this.linkClause(link[1], seg.match(now)));
      applied.push(`${link[0]}: ${seg.description}`);
    }
    return { match: clauses.length ? { $and: clauses } : {}, applied };
  }

  /** Records of `rel`'s owner whose linked records match `sub`. */
  private async linkClause(rel: Relation, sub0: Document): Promise<Document> {
    const sub = await this.engine.live(rel.entity, sub0); // linked records must be live too
    if ('local' in rel) {
      const ids = (await this.coll(rel.entity).find(sub, { projection: { _id: 1 }, maxTimeMS: MAX_TIME_MS }).toArray()).map((d) => d['_id'] as ObjectId);
      return { [rel.local]: { $in: ids } };
    }
    const ids = await this.coll(rel.entity).distinct(rel.foreign, sub, { maxTimeMS: MAX_TIME_MS });
    return { _id: { $in: ids } };
  }

  /** Spec filter -> engine filters: dates become exact ranges, between/nin become supported ops. */
  private toEngineFilters(r: Resolved, f: SpecFilter, now: Date, applied: string[]): Filter[] {
    const field = r.name;
    const vals = Array.isArray(f.value) ? f.value : f.value === undefined ? [] : [f.value];
    if (f.op === 'exists') return [{ field, op: 'exists', value: f.value === undefined ? true : f.value as boolean }];
    if (r.def.kind === 'date') {
      const p = (v: unknown) => {
        const period = resolvePeriod(String(v), now);
        if (!period) throw new ToolInputError(`"${String(v)}" is not a date for ${field}. Use a token like today, last_month, this_year, last_7_days, 2026-05 or 2026-05-14.`);
        return period;
      };
      const iso = (d: Date): string => d.toISOString();
      const a = p(vals[0]);
      if (f.op === 'between') {
        const b = p(vals[1] ?? vals[0]);
        applied.push(`${field} ${describePeriod({ start: a.start, end: b.end })}`);
        return [{ field, op: 'gte', value: iso(a.start) }, { field, op: 'lt', value: iso(b.end) }];
      }
      const out: Filter[] = {
        eq: [{ field, op: 'gte' as const, value: iso(a.start) }, { field, op: 'lt' as const, value: iso(a.end) }],
        in: [{ field, op: 'gte' as const, value: iso(a.start) }, { field, op: 'lt' as const, value: iso(a.end) }],
        gt: [{ field, op: 'gte' as const, value: iso(a.end) }],
        gte: [{ field, op: 'gte' as const, value: iso(a.start) }],
        lt: [{ field, op: 'lt' as const, value: iso(a.start) }],
        lte: [{ field, op: 'lt' as const, value: iso(a.end) }],
      }[f.op as 'eq'] ?? [];
      if (!out.length) throw new ToolInputError(`Operator "${f.op}" is not supported for date field ${field}. Use eq, between, gt, gte, lt, lte.`);
      applied.push(`${field} ${f.op} ${describePeriod(a)}`);
      return out;
    }
    if (f.op === 'between') {
      if (vals.length < 2) throw new ToolInputError(`between needs [from, to] for ${field}.`);
      return [{ field, op: 'gte', value: vals[0] as string | number }, { field, op: 'lte', value: vals[1] as string | number }];
    }
    if (vals.length === 0) throw new ToolInputError(`Filter on ${field} needs a value.`);
    if (f.op === 'nin') return [{ field, op: 'ne', value: vals as (string | number | boolean)[] }];
    return [{ field, op: f.op, value: vals.length === 1 ? (vals[0] as string | number | boolean) : (vals as (string | number | boolean)[]) }];
  }

  // ---------------------------------------------------------------- run
  async run(spec: QuerySpec, now = new Date()): Promise<SpecResult> {
    const { entity } = spec;
    const { match, applied } = await this.buildMatch(entity, spec.filters, spec.segments, now);
    const base = { mode: spec.mode, entity, applied };
    const mode = spec.groupBy.length ? 'group' : spec.mode === 'group' ? (spec.measure ? 'value' : 'count') : spec.mode;

    if (mode === 'count') {
      const count = await this.coll(entity).countDocuments(match, { maxTimeMS: MAX_TIME_MS });
      return { ...base, mode, count, interpretation: this.describe(spec, applied) };
    }
    if (mode === 'list') return { ...base, mode, ...(await this.list(spec, match)), interpretation: this.describe(spec, applied) };

    const measure = this.measure(spec);
    if (mode === 'value') {
      const raw = (await this.coll(entity).aggregate([{ $match: match }, ...measure.pre, { $group: { _id: null, ...measure.acc, _n: { $sum: 1 } } }], { maxTimeMS: MAX_TIME_MS }).toArray())[0];
      return { ...base, mode, value: raw ? measure.finalize(raw) : null, count: (raw?.['_n'] as number | undefined) ?? 0, measureLabel: measure.label, interpretation: this.describe(spec, applied) };
    }
    return { ...base, mode: 'group', ...(await this.group(spec, match, measure)), measureLabel: measure.label, interpretation: this.describe(spec, applied) };
  }

  private measure(spec: QuerySpec): { acc: Document; pre: Document[]; finalize: (g: Document) => number | null; label: string } {
    const m = spec.measure ?? { op: 'count' as const };
    if (m.op === 'count') return { acc: { v: { $sum: 1 } }, pre: [], finalize: (g) => g['v'] as number, label: 'count' };
    if (m.op === 'metric') {
      const metric = m.metric ? METRICS[m.metric] : undefined;
      if (!metric) throw new ToolInputError(`Unknown metric "${m.metric ?? ''}". Metrics: ${Object.keys(METRICS).join(', ')}`);
      if (metric.entity !== spec.entity) throw new ToolInputError(`Metric ${m.metric} is computed on entity "${metric.entity}".`);
      return { acc: metric.accumulators, pre: [], finalize: metric.finalize, label: metric.description };
    }
    if (!m.field) throw new ToolInputError(`measure ${m.op} needs a field.`);
    const r = this.resolve(spec.entity, m.field);
    if (r.via.length) throw new ToolInputError(`measure field must belong to ${spec.entity}; "${m.field}" is on ${r.entity}. Use entity "${r.entity}".`);
    if (m.op === 'count_distinct') {
      const pre = r.def.unwind ? [{ $unwind: `$${r.def.unwind}` }] : r.def.kind === 'user' ? [{ $unwind: `$${r.def.path}` }] : [];
      return { acc: { set: { $addToSet: `$${r.def.path}` } }, pre, finalize: (g) => (Array.isArray(g['set']) ? g['set'].length : 0), label: `distinct ${r.name}` };
    }
    if (r.def.kind !== 'number') throw new ToolInputError(`${m.op} needs a numeric field; "${r.name}" is ${r.def.kind}.`);
    return { acc: { v: { [`$${m.op}`]: `$${r.def.path}` } }, pre: [], finalize: (g) => (typeof g['v'] === 'number' ? Math.round(g['v'] * 100) / 100 : null), label: `${m.op} of ${r.name}` };
  }

  private async group(spec: QuerySpec, match: Document, measure: ReturnType<SpecCompiler['measure']>): Promise<Pick<SpecResult, 'groups' | 'total'>> {
    const pipeline: Document[] = [{ $match: match }, ...measure.pre];
    const keys: { def: FieldDef; bucket?: 'day' | 'month' | 'year' | undefined; name: string }[] = [];
    const idExpr: Document = {};
    for (const [i, g] of spec.groupBy.entries()) {
      const r = this.resolve(spec.entity, g.field);
      let prefix = '';
      if (r.via.length) {
        if (r.via.length > 1 || !('local' in (r.via[0] as Resolved['via'][number]).rel)) {
          throw new ToolInputError(`Can't group ${spec.entity} by "${g.field}". Group the linked entity instead (entity "${r.entity}", groupBy "${r.name}").`);
        }
        const rel = (r.via[0] as Resolved['via'][number]).rel as { entity: EntityName; local: string };
        const as = `_g${i}`;
        pipeline.push({ $lookup: { from: collectionOf(rel.entity), localField: rel.local, foreignField: '_id', as } }, { $unwind: { path: `$${as}`, preserveNullAndEmptyArrays: true } });
        prefix = `${as}.`;
      }
      if (r.def.unwind) pipeline.push({ $unwind: { path: `$${prefix}${r.def.unwind}`, preserveNullAndEmptyArrays: true } });
      else if (r.def.kind === 'user') pipeline.push({ $unwind: { path: `$${prefix}${r.def.path}`, preserveNullAndEmptyArrays: true } });
      const path = `$${prefix}${r.def.path}`;
      idExpr[`k${i}`] = r.def.kind === 'date' ? { $dateToString: { format: { day: '%Y-%m-%d', month: '%Y-%m', year: '%Y' }[g.bucket ?? 'month'], date: path } } : path;
      keys.push({ def: r.def, bucket: g.bucket, name: r.name });
    }
    pipeline.push({ $group: { _id: idExpr, ...measure.acc, _n: { $sum: 1 } } });
    const rowsRaw = await this.coll(spec.entity).aggregate(pipeline, { maxTimeMS: MAX_TIME_MS }).toArray();
    let groups = [];
    for (const g of rowsRaw) {
      const id = (g['_id'] ?? {}) as Document;
      const labels = await Promise.all(keys.map((k, i) => this.label(k.def, id[`k${i}`])));
      groups.push({ key: labels.join(' · '), keys: labels, value: measure.finalize(g), count: g['_n'] as number });
    }
    if (spec.having) {
      const { op, value } = spec.having;
      const ok = (v: number | null): boolean => v !== null && ({ gt: v > value, gte: v >= value, lt: v < value, lte: v <= value, eq: v === value }[op]);
      groups = groups.filter((g) => ok(g.value));
    }
    const byKey = spec.sort && spec.sort.by !== 'value' ? keys.findIndex((k) => k.name.toLowerCase() === spec.sort?.by.toLowerCase()) : -1;
    const timeline = !spec.sort && keys.length === 1 && keys[0]?.def.kind === 'date';
    const dir = (spec.sort?.dir ?? (timeline ? 'asc' : 'desc')) === 'asc' ? 1 : -1;
    groups.sort((a, b) => (byKey >= 0 || timeline
      ? dir * String(a.keys[Math.max(byKey, 0)]).localeCompare(String(b.keys[Math.max(byKey, 0)]))
      : dir * ((a.value ?? -Infinity) - (b.value ?? -Infinity))) || a.key.localeCompare(b.key));
    return { total: groups.length, groups: groups.slice(0, spec.limit ?? 50) };
  }

  private async list(spec: QuerySpec, match: Document): Promise<Pick<SpecResult, 'rows' | 'total'>> {
    const names = spec.fields.length ? spec.fields : ENTITIES[spec.entity].listFields;
    const cols = names.map((n) => ({ n, r: this.resolve(spec.entity, n) }));
    const projection: Document = {};
    const linked = new Map<string, { rel: { entity: EntityName; local: string }; cols: typeof cols }>();
    for (const c of cols) {
      if (!c.r.via.length) { projection[c.r.def.path] = 1; continue; }
      const v = c.r.via;
      if (v.length > 1 || !('local' in (v[0] as Resolved['via'][number]).rel)) throw new ToolInputError(`Column "${c.n}" can't be listed on ${spec.entity}. List entity "${c.r.entity}" instead.`);
      const first = v[0] as Resolved['via'][number];
      const rel = first.rel as { entity: EntityName; local: string };
      projection[rel.local] = 1;
      const g = linked.get(first.name) ?? { rel, cols: [] };
      g.cols.push(c); linked.set(first.name, g);
    }
    let cursor = this.coll(spec.entity).find(match, { projection, maxTimeMS: MAX_TIME_MS });
    if (spec.sort && spec.sort.by !== 'value') {
      const s = this.resolve(spec.entity, spec.sort.by);
      if (!s.via.length) cursor = cursor.sort({ [s.def.path]: spec.sort.dir === 'asc' ? 1 : -1 });
    }
    const raw = await cursor.limit(Math.min(spec.limit ?? 50, 200)).toArray();
    const parents = new Map<string, Map<string, Document>>();
    for (const [name, g] of linked) {
      const ids = raw.map((r) => r[g.rel.local]).filter((x) => x !== null && x !== undefined);
      const proj: Document = {};
      for (const c of g.cols) proj[c.r.def.path] = 1;
      const docs = await this.coll(g.rel.entity).find({ _id: { $in: ids } }, { projection: proj }).toArray();
      parents.set(name, new Map(docs.map((d) => [String(d['_id']), d])));
    }
    const rows: Record<string, unknown>[] = [];
    for (const r of raw) {
      const row: Record<string, unknown> = {};
      for (const c of cols) {
        let src: Document = r;
        if (c.r.via.length) { const first = c.r.via[0] as Resolved['via'][number]; src = parents.get(first.name)?.get(String(r[(first.rel as { local: string }).local])) ?? {}; }
        row[c.n] = await this.cell(c.r.def, getPath(src, c.r.def.path));
      }
      rows.push(row);
    }
    return { rows, total: await this.coll(spec.entity).countDocuments(match, { maxTimeMS: MAX_TIME_MS }) };
  }

  private async label(def: FieldDef, v: unknown): Promise<string> {
    if (v === null || v === undefined || v === '') return '(none)';
    if (def.kind === 'user') return this.engine.userName(v);
    if (def.kind === 'taskcode') return this.engine.taskCode(v);
    return String(v);
  }

  private async cell(def: FieldDef, v: unknown): Promise<unknown> {
    if (def.kind === 'user') return Promise.all((Array.isArray(v) ? v : v ? [v] : []).map((x) => this.engine.userName(x)));
    if (def.kind === 'taskcode') return this.engine.taskCode(v);
    if (def.kind === 'date') return ymdOf(v) ?? null;
    if (Array.isArray(v)) return v.filter((x) => typeof x !== 'object').join(', ');
    return typeof v === 'string' && v.length > 200 ? `${v.slice(0, 200)}…` : v ?? null;
  }

  /** Plain-language reading of the spec (shown with every answer). */
  describe(spec: QuerySpec, applied: string[]): string {
    const what = { count: 'Count of', list: 'List of', group: 'Breakdown of', value: 'Value over' }[spec.groupBy.length ? 'group' : spec.mode];
    const parts = [`${what} ${spec.entity}`];
    if (applied.length) parts.push(`where ${applied.join(' and ')}`);
    if (spec.groupBy.length) parts.push(`grouped by ${spec.groupBy.map((g) => `${g.field}${g.bucket ? ` (per ${g.bucket})` : ''}`).join(' and ')}`);
    if (spec.measure && spec.measure.op !== 'count') parts.push(spec.measure.op === 'metric' ? `measuring ${spec.measure.metric ?? ''}` : `measuring ${spec.measure.op} of ${spec.measure.field ?? ''}`);
    if (spec.having) parts.push(`keeping groups with ${spec.measure?.op ?? 'count'} ${spec.having.op} ${spec.having.value}`);
    if (spec.sort) parts.push(`sorted by ${spec.sort.by} ${spec.sort.dir}`);
    if (spec.limit) parts.push(`top ${spec.limit}`);
    return parts.join(', ');
  }
}

function getPath(o: Document, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, k) => (Array.isArray(acc) ? acc.map((x) => (x && typeof x === 'object' ? (x as Document)[k] : undefined)) : acc && typeof acc === 'object' ? (acc as Document)[k] : undefined), o);
}
