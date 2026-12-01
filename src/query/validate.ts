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
import { SEGMENTS } from '../semantic/model.js';
import { COLLECTIONS, ENTITY_OF, LINKS, allowedPaths, fieldByPath, isAllowedPath, isCollection } from './schema.js';
import type { CollectionName } from '../db/projections.js';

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
export const MACROS = new Set(['$user', '$task', '$inPeriod', '$periodStart', '$periodEnd', '$now', '$segment']);
/** Stages after which documents no longer have the collection's shape (field checks stop there). */
const RESHAPING = new Set(['$group', '$project', '$replaceRoot', '$replaceWith', '$count', '$bucket', '$bucketAuto', '$sortByCount', '$facet', '$unset']);

const MAX_STAGES = 15;
const MAX_DEPTH = 30;

export interface ModelQuery { purpose: string; collection: string; pipeline: Document[] }

const err = (m: string): never => { throw new ToolInputError(m); };
const isObj = (v: unknown): v is Document => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);

/** Validates (and fixes value casing in) a copy of the query. Returns the cleaned query and notes about fixes. */
export async function validateQuery(q0: ModelQuery, engine: QueryEngine): Promise<{ query: ModelQuery & { collection: CollectionName }; notes: string[] }> {
  const notes: string[] = [];
  if (!isCollection(q0.collection)) err(`Unknown collection "${q0.collection}". Collections: ${COLLECTIONS.join(', ')}.`);
  const q = structuredClone(q0) as ModelQuery & { collection: CollectionName };
  await checkPipeline(q.pipeline, q.collection, engine, notes, 0);
  return { query: q, notes };
}

async function checkPipeline(pipeline: unknown, coll: CollectionName, engine: QueryEngine, notes: string[], level: number): Promise<void> {
  if (!Array.isArray(pipeline) || pipeline.length === 0) err('pipeline must be a non-empty array of stages.');
  const stages = pipeline as unknown[];
  if (stages.length > MAX_STAGES) err(`pipeline has ${stages.length} stages; the maximum is ${MAX_STAGES}. Simplify it.`);
  scanOperators(stages, 0);

  let shaped = false;
  const known = new Set<string>(); // fields added by earlier stages ($addFields, $lookup as, $unwind includeArrayIndex)
  const ctx = { coll, engine, notes, known };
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
        if (!shaped && typeof body['localField'] === 'string') checkPath(body['localField'], ctx);
        if (typeof body['foreignField'] === 'string' && !isAllowedPath(from as CollectionName, body['foreignField'])) err(`$lookup foreignField "${body['foreignField']}" is not a field of ${from}.`);
        if (body['pipeline'] !== undefined) await checkPipeline(body['pipeline'], from as CollectionName, engine, notes, level + 1);
        known.add(String(body['as']).split('.')[0] as string);
        break;
      }
      case '$graphLookup': {
        if (!isObj(body)) err('$graphLookup needs an object.');
        if (body['from'] !== 'users') err('$graphLookup is only available on "users" (reporting lines).');
        for (const f of ['connectFromField', 'connectToField']) if (typeof body[f] === 'string' && !isAllowedPath('users', body[f] as string)) err(`$graphLookup ${f} "${String(body[f])}" is not a users field.`);
        if (!shaped) refs(body['startWith'], ctx);
        if (typeof body['as'] !== 'string') err('$graphLookup needs "as".');
        known.add(String(body['as']));
        break;
      }
      case '$facet': {
        if (!isObj(body)) err('$facet needs an object of sub-pipelines.');
        for (const sub of Object.values(body as Document)) await checkPipeline(sub, coll, engine, notes, level + 1);
        break;
      }
      case '$match':
        if (!isObj(body)) err('$match needs an object.');
        if (!shaped) await checkMatch(body as Document, ctx);
        break;
      case '$unwind': {
        const path = typeof body === 'string' ? body : isObj(body) ? body['path'] : undefined;
        if (typeof path !== 'string' || !path.startsWith('$')) err('$unwind needs a field path like "$developers".');
        if (!shaped) checkPath((path as string).slice(1), ctx);
        if (isObj(body) && typeof body['includeArrayIndex'] === 'string') known.add(body['includeArrayIndex']);
        break;
      }
      case '$sort':
        if (!isObj(body)) err('$sort needs an object like {"count": -1}.');
        if (!shaped) for (const k of Object.keys(body as Document)) checkPath(k, ctx);
        break;
      case '$addFields': case '$set':
        if (!isObj(body)) err(`${op} needs an object.`);
        if (!shaped) refs(Object.values(body as Document), ctx);
        for (const k of Object.keys(body as Document)) known.add(k.split('.')[0] as string);
        break;
      case '$limit': case '$skip':
        if (typeof body !== 'number' || !Number.isInteger(body) || body < 0) err(`${op} needs a non-negative integer.`);
        break;
      default:
        if (!shaped && op !== '$count') refs(body, ctx);
    }
    if (RESHAPING.has(op)) shaped = true;
  }
}

/** Denied operators anywhere, depth limit. Macros and normal operators pass. */
function scanOperators(v: unknown, depth: number): void {
  if (depth > MAX_DEPTH) err('The pipeline is nested too deeply.');
  if (Array.isArray(v)) { for (const x of v) scanOperators(x, depth + 1); return; }
  if (!isObj(v)) return;
  for (const [k, x] of Object.entries(v)) {
    if (DENIED_OPERATORS.has(k)) err(`"${k}" is not allowed (read-only queries without server-side code).`);
    if (k === '$segment') checkSegments(x);
    scanOperators(x, depth + 1);
  }
}

function checkSegments(v: unknown): void {
  for (const s of Array.isArray(v) ? v : [v]) if (typeof s !== 'string' || !SEGMENTS[s]) err(`Unknown segment "${String(s)}". Segments: ${Object.keys(SEGMENTS).join(', ')}.`);
}

interface Ctx { coll: CollectionName; engine: QueryEngine; notes: string[]; known: Set<string> }

function checkPath(p: string, ctx: Ctx): void {
  if (p.startsWith('$')) return; // variables / operators handled elsewhere
  const root = p.split('.')[0] as string;
  if (ctx.known.has(root) || isAllowedPath(ctx.coll, p)) return;
  const fields = allowedPaths(ctx.coll).filter((f) => f !== '_id');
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
    if (k === '$segment') {
      for (const s of Array.isArray(v) ? v : [v]) {
        const seg = SEGMENTS[String(s)];
        if (seg && ENTITY_OF[ctx.coll] !== seg.entity) err(`Segment "${String(s)}" is about ${seg.entity}, not ${ctx.coll}. Use it in a pipeline on that collection, or inside a $lookup sub-pipeline.`);
      }
      continue;
    }
    if (k.startsWith('$')) continue; // $text etc. are rejected by Mongo itself if invalid; denied ones were caught above
    checkPath(k, ctx);
    await checkValue(k, v, m, ctx);
  }
}

/** Value rules for a field condition in $match (only for fields whose kind is known). */
async function checkValue(field: string, v: unknown, parent: Document, ctx: Ctx): Promise<void> {
  const def = fieldByPath(ctx.coll, field);
  const linkTo = LINKS[ctx.coll]?.[field];
  const plain = (x: unknown): string[] => {
    if (typeof x === 'string') return [x];
    if (Array.isArray(x)) return x.filter((y): y is string => typeof y === 'string');
    if (isObj(x)) return Object.entries(x).filter(([op]) => VALUE_OPS.has(op)).flatMap(([, y]) => plain(y));
    return [];
  };
  const strings = plain(v);
  if (!strings.length) return;

  if (def?.kind === 'user') err(`${field} holds user ids: write {"$user": "${strings[0]}"} instead of the name (inside $in: [{"$user": "A"}, {"$user": "B"}]).`);
  if (def?.kind === 'taskcode' || linkTo === 'tasks') err(`${field} holds task ids: write {"$task": "${strings[0]}"} (a project code) instead of the text.`);
  if (linkTo) err(`${field} holds ${linkTo} ids, not text. Filter ${linkTo} through a $lookup instead.`);
  if (def?.kind === 'date' && strings.some((s) => !/^\d{4}-\d{2}-\d{2}/.test(s))) err(`${field} is a date: use {"$inPeriod": "last_month"} or {"$inPeriod": ["2026-11-01", "2026-11-30"]}.`);

  if (def?.kind === 'enum') {
    const e = ENTITY_OF[ctx.coll];
    if (!e) return;
    const known = await ctx.engine.enumValues(e, def);
    for (const s of strings) {
      if (known.includes(s)) continue;
      const fixed = known.find((k) => k.toLowerCase() === s.toLowerCase());
      if (fixed) { replaceValue(parent, field, s, fixed); ctx.notes.push(`${field} "${s}" -> "${fixed}"`); continue; }
      const close = known.filter((k) => k.toLowerCase().includes(s.toLowerCase()) || s.toLowerCase().includes(k.toLowerCase()));
      err(`"${s}" is not a stored value of ${ctx.coll}.${field}.${close.length ? ` Did you mean: ${close.join(' | ')}?` : ''} Values: ${known.slice(0, 40).join(' | ')}. For business terms use a segment.`);
    }
  }
}

function replaceValue(parent: Document, field: string, from: string, to: string): void {
  const swap = (x: unknown): unknown => (x === from ? to : Array.isArray(x) ? x.map(swap) : isObj(x) ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, swap(y)])) : x);
  parent[field] = swap(parent[field]);
}
