/**
 * Validator for model-written aggregation pipelines. Two jobs:
 *  1. Safety (hard rules): read-only stages only, no server-side JavaScript, no writes, no other databases or
 *     non-allow-listed collections, bounded size. The executor additionally projects every pipeline down to the
 *     allow-listed fields (execute.ts), so even a missed case can't read a sensitive field.
 *  2. Accuracy (repair messages): unknown fields, values that are not stored values, names on id fields, plain
 *     dates. Each error says exactly how to fix it; the graph feeds it back to the model (self-correction).
 *
 * Runs on the model's pipeline BEFORE macro expansion ($user, $task, $inPeriod… are allowed here).
 */
import type { Document } from 'mongodb';
import { ToolInputError, type QueryEngine } from '../analytics/engine.js';
import type { CollectionName } from '../db/projections.js';
import type { ScannedSchema } from '../db/schema-scan.js';
import { COLLECTIONS, isAllowedPath, isCollection } from './schema.js';
import { resolvePeriod } from '../semantic/dates.js';

export const ALLOWED_STAGES = new Set([
  '$match', '$group', '$project', '$addFields', '$set', '$unset', '$unwind', '$lookup', '$graphLookup', '$sort', '$limit',
  '$skip', '$count', '$facet', '$bucket', '$bucketAuto', '$sortByCount', '$replaceRoot', '$replaceWith', '$sample',
]);
/** Never allowed anywhere (writes, server-side JS, cross-database/collection reads, admin stages). */
export const DENIED_OPERATORS = new Set([
  '$where', '$function', '$accumulator', '$out', '$merge', '$unionWith', '$currentOp', '$collStats', '$indexStats',
  '$planCacheStats', '$listSessions', '$listLocalSessions', '$changeStream', '$documents', '$search', '$searchMeta',
  '$vectorSearch', '$listSearchIndexes', '$queryStats', '$shardedDataDistribution',
]);
export const MACROS = new Set(['$user', '$task', '$inPeriod', '$periodStart', '$periodEnd', '$now']);
const OPAQUE_RESHAPING = new Set(['$replaceRoot', '$replaceWith', '$count', '$bucket', '$bucketAuto', '$sortByCount', '$facet', '$unset']);

const MAX_STAGES = 15;
const MAX_DEPTH = 30;

export interface ModelQuery { purpose: string; collection: string; pipeline: Document[] }

const err = (m: string): never => { throw new ToolInputError(m); };
const isObj = (v: unknown): v is Document => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);

/** Validates (and fixes value casing in) a copy of the query. Returns the cleaned query and notes about fixes. */
export async function validateQuery(q0: ModelQuery, engine: QueryEngine): Promise<{ query: ModelQuery & { collection: CollectionName }; notes: string[] }> {
  const notes: string[] = [];
  if (!isCollection(q0.collection)) err(`Unknown collection "${q0.collection}". Collections: ${COLLECTIONS.join(', ')}.`);
  const schema = await engine.getSchema();
  const q = structuredClone(q0) as ModelQuery & { collection: CollectionName };
  await checkPipeline(q.pipeline, q.collection, engine, schema, notes, 0);
  return { query: q, notes };
}

async function checkPipeline(
  pipeline: unknown,
  coll: CollectionName,
  engine: QueryEngine,
  schema: ScannedSchema,
  notes: string[],
  level: number,
): Promise<void> {
  if (!Array.isArray(pipeline) || pipeline.length === 0) err('pipeline must be a non-empty array of stages.');
  const stages = pipeline as unknown[];
  if (stages.length > MAX_STAGES) err(`pipeline has ${stages.length} stages; the maximum is ${MAX_STAGES}. Simplify it.`);
  scanOperators(stages, 0);

  let shaped = false;
  let opaqueShape = false;
  const known = new Set<string>();
  const ctx: Ctx = { coll, engine, schema, notes, known, get shaped() { return shaped; }, get opaqueShape() { return opaqueShape; } };

  for (const [i, raw] of stages.entries()) {
    if (!isObj(raw)) err(`Stage ${i + 1} must be an object like {"$match": {...}}.`);
    const keys = Object.keys(raw as Document);
    if (keys.length !== 1) err(`Stage ${i + 1} must have exactly one operator, found: ${keys.join(', ') || 'none'}.`);
    const op = keys[0] as string;
    const body = (raw as Document)[op];
    if (!ALLOWED_STAGES.has(op)) err(`Stage "${op}" is not allowed. Allowed stages: ${[...ALLOWED_STAGES].join(' ')}.`);

    switch (op) {
      case '$lookup': {
        if (!isObj(body)) err('$lookup needs an object.');
        const from = String(body['from'] ?? '');
        if (!isCollection(from)) err(`$lookup from "${from}" is not an available collection. Collections: ${COLLECTIONS.join(', ')}.`);
        if (typeof body['as'] !== 'string') err('$lookup needs "as".');
        if (typeof body['localField'] === 'string') checkPath(body['localField'], ctx);
        if (typeof body['foreignField'] === 'string' && !hasSchemaField(schema, from as CollectionName, body['foreignField'])) {
          err(`$lookup foreignField "${body['foreignField']}" is not a field of ${from}.`);
        }
        if (body['pipeline'] !== undefined) await checkPipeline(body['pipeline'], from as CollectionName, engine, schema, notes, level + 1);
        known.add(String(body['as']).split('.')[0] as string);
        break;
      }
      case '$graphLookup': {
        if (!isObj(body)) err('$graphLookup needs an object.');
        if (body['from'] !== 'users') err('$graphLookup is only available on "users" (reporting lines).');
        for (const f of ['connectFromField', 'connectToField']) {
          if (typeof body[f] === 'string' && !hasSchemaField(schema, 'users', body[f] as string)) {
            err(`$graphLookup ${f} "${String(body[f])}" is not a users field.`);
          }
        }
        refs(body['startWith'], ctx);
        if (typeof body['as'] !== 'string') err('$graphLookup needs "as".');
        known.add(String(body['as']));
        break;
      }
      case '$facet': {
        if (!isObj(body)) err('$facet needs an object of sub-pipelines.');
        for (const sub of Object.values(body as Document)) await checkPipeline(sub, coll, engine, schema, notes, level + 1);
        shaped = true;
        opaqueShape = true;
        break;
      }
      case '$match':
        if (!isObj(body)) err('$match needs an object.');
        await checkMatch(body as Document, ctx);
        break;
      case '$unwind': {
        const path = typeof body === 'string' ? body : isObj(body) ? body['path'] : undefined;
        if (typeof path !== 'string' || !path.startsWith('$')) err('$unwind needs a field path like "$developers".');
        checkPath((path as string).slice(1), ctx);
        if (isObj(body) && typeof body['includeArrayIndex'] === 'string') known.add(body['includeArrayIndex']);
        break;
      }
      case '$sort':
        if (!isObj(body)) err('$sort needs an object like {"count": -1}.');
        for (const k of Object.keys(body as Document)) checkPath(k, ctx);
        break;
      case '$addFields': case '$set':
        if (!isObj(body)) err(`${op} needs an object.`);
        refs(Object.values(body as Document), ctx);
        for (const k of Object.keys(body as Document)) known.add(k.split('.')[0] as string);
        break;
      case '$project': {
        if (!isObj(body)) err('$project needs an object.');
        const entries = Object.entries(body as Document);
        for (const [k, v] of entries) {
          if (v === 1 || v === true) checkPath(k, ctx);
          else if (v === 0 || v === false) { if (k !== '_id') checkPath(k, ctx); }
          else refs(v, ctx);
        }
        // Update known output shape
        const nextKnown = new Set<string>();
        const hasIdZero = (body as Document)['_id'] === 0 || (body as Document)['_id'] === false;
        if (!hasIdZero) nextKnown.add('_id');
        for (const [k, v] of entries) {
          if (v !== 0 && v !== false) nextKnown.add(k.split('.')[0] as string);
        }
        known.clear();
        for (const k of nextKnown) known.add(k);
        shaped = true;
        opaqueShape = false;
        break;
      }
      case '$group': {
        if (!isObj(body)) err('$group needs an object.');
        refs(body, ctx);
        const nextKnown = new Set<string>(Object.keys(body as Document));
        known.clear();
        for (const k of nextKnown) known.add(k);
        shaped = true;
        opaqueShape = false;
        break;
      }
      case '$limit': case '$skip':
        if (typeof body !== 'number' || !Number.isInteger(body) || body < 0) err(`${op} needs a non-negative integer.`);
        break;
      default:
        if (op !== '$count') refs(body, ctx);
        if (OPAQUE_RESHAPING.has(op)) {
          shaped = true;
          opaqueShape = true;
        }
    }
  }
}

/** Denied operators anywhere, depth limit. */
function scanOperators(v: unknown, depth: number): void {
  if (depth > MAX_DEPTH) err('The pipeline is nested too deeply.');
  if (Array.isArray(v)) { for (const x of v) scanOperators(x, depth + 1); return; }
  if (!isObj(v)) return;
  for (const [k, x] of Object.entries(v)) {
    if (DENIED_OPERATORS.has(k)) err(`"${k}" is not allowed (read-only queries without server-side code).`);
    if (k === '$segment') err('"$segment" is not supported. Write the explicit MongoDB $match conditions instead.');
    scanOperators(x, depth + 1);
  }
}

interface Ctx {
  coll: CollectionName;
  engine: QueryEngine;
  schema: ScannedSchema;
  notes: string[];
  known: Set<string>;
  readonly shaped: boolean;
  readonly opaqueShape: boolean;
}

function hasSchemaField(schema: ScannedSchema, coll: CollectionName, p: string): boolean {
  if (p === '_id') return true;
  if (!isAllowedPath(coll, p)) return false;
  const fields = schema.collections[coll]?.fields;
  if (!fields || Object.keys(fields).length === 0) return true; // empty collection fallback
  return p in fields || Object.keys(fields).some((f) => f.startsWith(`${p}.`) || p.startsWith(`${f}.`));
}

function checkPath(p: string, ctx: Ctx): void {
  if (p.startsWith('$')) return;
  if (ctx.opaqueShape) return;
  const root = p.split('.')[0] as string;
  if (ctx.shaped) {
    if (ctx.known.has(root)) return;
    err(`Unknown field "${p}" after reshaping. Available fields: ${[...ctx.known].join(', ')}.`);
  }
  if (ctx.known.has(root) || hasSchemaField(ctx.schema, ctx.coll, p)) return;
  const fields = Object.keys(ctx.schema.collections[ctx.coll]?.fields ?? {});
  err(`Unknown field "${p}" on ${ctx.coll}. Fields: ${fields.join(', ')}.`);
}

/** Field references inside expressions: strings "$field.path" (not "$$variables"). */
function refs(v: unknown, ctx: Ctx): void {
  if (typeof v === 'string') { if (v.startsWith('$') && !v.startsWith('$$')) checkPath(v.slice(1), ctx); return; }
  if (Array.isArray(v)) { for (const x of v) refs(x, ctx); return; }
  if (!isObj(v)) return;
  for (const [k, x] of Object.entries(v)) { if (MACROS.has(k)) continue; refs(x, ctx); }
}

const LOGICAL = new Set(['$and', '$or', '$nor']);
const VALUE_OPS = new Set(['$eq', '$ne', '$in', '$nin']);

async function checkMatch(m: Document, ctx: Ctx): Promise<void> {
  for (const [k, v] of Object.entries(m)) {
    if (LOGICAL.has(k)) {
      if (!Array.isArray(v)) err(`${k} needs an array of conditions.`);
      for (const c of v as unknown[]) if (isObj(c)) await checkMatch(c, ctx);
      continue;
    }
    if (k === '$expr') { refs(v, ctx); continue; }
    if (k.startsWith('$')) continue;
    checkPath(k, ctx);
    if (!ctx.shaped) await checkValue(k, v, m, ctx);
  }
}

/** Value rules for a field condition in $match, checked against the scanned schema and real DB values. */
async function checkValue(field: string, v: unknown, parent: Document, ctx: Ctx): Promise<void> {
  const def = ctx.schema.collections[ctx.coll]?.fields[field];
  if (!def) return;

  const plain = (x: unknown): string[] => {
    if (typeof x === 'string') return [x];
    if (Array.isArray(x)) return x.filter((y): y is string => typeof y === 'string');
    if (isObj(x)) return Object.entries(x).filter(([op]) => VALUE_OPS.has(op)).flatMap(([, y]) => plain(y));
    return [];
  };
  const strings = plain(v);

  if (def.type === 'objectId') {
    if (!strings.length) return;
    if (def.ref === 'users') {
      parent[field] = mapStrings(v, (s) => ({ $user: s }));
      ctx.notes.push(`${field}: name treated as a person`);
      return;
    }
    if (def.ref === 'tasks') {
      parent[field] = mapStrings(v, (s) => ({ $task: s }));
      ctx.notes.push(`${field}: code treated as a task`);
      return;
    }
    if (def.ref) err(`${field} holds ${def.ref} ids, not text. Filter ${def.ref} through a $lookup instead.`);
  }

  if (def.type === 'date') {
    const nonIso = strings.filter((s) => !/^\d{4}-\d{2}-\d{2}/.test(s));
    if (nonIso.length) {
      const now = new Date();
      if (nonIso.length === 1 && strings.length === 1 && resolvePeriod(nonIso[0] as string, now)) {
        parent[field] = { $inPeriod: nonIso[0] };
        ctx.notes.push(`${field}: "${nonIso[0]}" treated as a date period`);
        return;
      }
      err(`${field} is a date: use {"$inPeriod": "last_month"} or {"$inPeriod": ["2026-11-01", "2026-11-30"]}.`);
    }
  }

  if (def.type === 'string') {
    const isEnum = Boolean(def.distinctValues?.length);
    for (const s of strings) {
      const r = await ctx.engine.resolveValue(ctx.coll, field, s, isEnum);
      if (r.value !== s) {
        replaceValue(parent, field, s, r.value);
        if (r.note) ctx.notes.push(r.note);
      }
    }
    if (isObj(v) && typeof v['$regex'] === 'string') {
      const known = await ctx.engine.distinctStrings(ctx.coll, field);
      if (known.length > 0) {
        const flags = typeof v['$options'] === 'string' ? v['$options'] : '';
        try {
          const re = new RegExp(v['$regex'], flags);
          if (!known.some((k) => re.test(k))) {
            err(`Regex "${v['$regex']}" on ${ctx.coll}.${field} matched no stored values. Sample values: ${known.slice(0, 10).join(' | ')}.`);
          }
        } catch {
          err(`Invalid regex "${v['$regex']}" on ${ctx.coll}.${field}.`);
        }
      }
    }
  }
}

function mapStrings(v: unknown, fn: (s: string) => unknown): unknown {
  if (typeof v === 'string') return fn(v);
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? fn(x) : mapStrings(x, fn)));
  if (isObj(v)) {
    return Object.fromEntries(
      Object.entries(v).map(([k, y]) => [k, VALUE_OPS.has(k) ? mapStrings(y, fn) : y]),
    );
  }
  return v;
}

function replaceValue(parent: Document, field: string, from: string, to: string): void {
  const swap = (x: unknown): unknown => (x === from ? to : Array.isArray(x) ? x.map(swap) : isObj(x) ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, swap(y)])) : x);
  parent[field] = swap(parent[field]);
}
