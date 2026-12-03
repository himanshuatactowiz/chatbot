/**
 * Validator for model-written aggregation pipelines. Two jobs:
 *  1. Safety (hard rules): read-only stages only, no server-side JavaScript, no writes, no other databases or
 *     non-allow-listed collections, bounded size. The executor additionally projects every pipeline down to the
 *     allow-listed fields (execute.ts), so even a missed case can't read a sensitive field.
 *  2. Accuracy (repair messages): unknown fields, values that are not stored values, names on id fields, plain
 *     dates. Each error says exactly how to fix it; the graph feeds it back to the model (self-correction).
 *
 * Runs on the model's pipeline BEFORE macro expansion ($user, $task, $inPeriod… are allowed here); glossary terms
 * ($term) are expanded first.
 */
import type { Document } from 'mongodb';
import { ToolInputError, type QueryEngine } from '../analytics/engine.js';
import type { CollectionName } from '../db/projections.js';
import type { ScannedSchema } from '../db/schema-scan.js';
import { COLLECTIONS, isAllowedPath, isCollection } from './schema.js';
import { resolvePeriod } from '../semantic/dates.js';
import { glossary } from '../semantic/glossary.js';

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
  // Dashboard terms ({"$term": "currently in delay"}) become their stored stages first, so everything below checks
  // (and the answer shows) the real conditions.
  q.pipeline = glossary.expandTerms(q.pipeline, q.collection, notes) as Document[];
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

function hasSchemaField(schema: ScannedSchema, coll: CollectionName, p0: string): boolean {
  // Array positions ("previousSubmittedInfo.0", "developers.0") refer to the array field itself.
  const p = p0.split('.').filter((s) => !/^\d+$/.test(s)).join('.');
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
  const related = relatedFields(ctx.schema, ctx.coll, p);
  err(`Unknown field "${p}" on ${ctx.coll}. Fields: ${fields.join(', ')}.${related}`);
}

/** Words of a field name or description: "typeOfPlatform" -> type, of, platform. */
const words = (s: string): string[] => s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);

/**
 * Where an unknown field's concept lives in a linked collection, from the scanned links (ref ids) and descriptions:
 * "platform" asked on tasks -> domains.typeOfPlatform, domains.name (domains.taskId = tasks._id).
 */
function relatedFields(schema: ScannedSchema, coll: CollectionName, missing: string): string {
  const want = words(missing);
  if (!want.length) return '';
  const links: { other: CollectionName; how: string }[] = [];
  for (const [name, c] of Object.entries(schema.collections) as [CollectionName, ScannedSchema['collections'][CollectionName]][]) {
    if (name === coll) continue;
    for (const f of Object.values(c.fields)) if (f.ref === coll) links.push({ other: name, how: `${name}.${f.path} = ${coll}._id` });
  }
  for (const f of Object.values(schema.collections[coll]?.fields ?? {})) {
    if (f.ref && f.ref !== coll) links.push({ other: f.ref, how: `${coll}.${f.path} = ${f.ref}._id` });
  }
  // Same field name first, then words in the field name, then words in its description.
  const score = (path: string, description = ''): number => {
    if (path.toLowerCase() === missing.toLowerCase()) return 100;
    const inPath = words(path); const inDesc = words(description);
    return want.reduce((n, w) => n + (inPath.includes(w) ? 3 : 0) + (inDesc.includes(w) ? 1 : 0), 0);
  };
  const byColl = new Map<CollectionName, string[]>();
  for (const { other, how } of links) byColl.set(other, [...(byColl.get(other) ?? []), how]);
  const hits: string[] = [];
  for (const [other, hows] of byColl) {
    const found = Object.values(schema.collections[other]?.fields ?? {})
      .filter((f) => f.path.split('.').length <= 2)
      .map((f) => ({ path: `${other}.${f.path}`, s: score(f.path, f.description) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 4)
      .map((x) => x.path);
    if (found.length) hits.push(`${found.join(', ')} (join: ${hows.join(' or ')})`);
  }
  return hits.length ? ` Related fields in linked collections: ${hits.join('; ')}.` : '';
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
    if (!ctx.shaped) {
      await retargetMacros(k, m, ctx);
      await checkValue(k, m[k], m, ctx);
    }
  }
}

/** Collection whose id each macro stands for. */
const ID_MACROS: Record<string, CollectionName> = { $task: 'tasks', $user: 'users' };
const MACRO_EXAMPLE: Record<string, string> = { $task: 'RD-652', $user: 'Ajay Chauhan' };

/**
 * {"$task": "RD-655"} / {"$user": "Ajay"} mean "this task / person". Make them fit the field they are used on, from the
 * field's scanned type: an id field of that collection (or its _id) keeps the macro (-> ObjectId at expansion); a text
 * field gets the canonical text (the exact project code / the person's full name). Several values
 * ({"$task": ["A","B"]} or {"$task": {"$in": [...]}}) become {"$in": [{"$task": "A"}, {"$task": "B"}]}.
 */
async function retargetMacros(field: string, parent: Document, ctx: Ctx): Promise<void> {
  const def = ctx.schema.collections[ctx.coll]?.fields[field];
  const holdsIdsOf = field === '_id' ? ctx.coll : def?.type === 'objectId' ? def.ref : undefined;
  const fix = async (x: unknown): Promise<unknown> => {
    if (Array.isArray(x)) return Promise.all(x.map(fix));
    if (!isObj(x)) return x;
    const keys = Object.keys(x);
    const macro = keys.length === 1 ? keys[0] as string : '';
    const target = ID_MACROS[macro];
    if (!target) {
      // Only descend into value operators: {"$in": [{"$task": …}]}, {"$ne": {"$user": …}}.
      const out: Document = {};
      for (const [k, y] of Object.entries(x)) out[k] = VALUE_OPS.has(k) ? await fix(y) : y;
      return out;
    }
    const arg = x[macro];
    const list = Array.isArray(arg) ? arg : isObj(arg) && Array.isArray(arg['$in']) && Object.keys(arg).length === 1 ? arg['$in'] as unknown[] : undefined;
    if (list) return { $in: await Promise.all(list.map((a) => fix({ [macro]: a }))) };
    if (typeof arg !== 'string' || !arg.trim()) {
      err(`${macro} takes one value as text, e.g. {"${macro}": "${MACRO_EXAMPLE[macro] ?? ''}"}; for several use {"$in": [{"${macro}": "A"}, {"${macro}": "B"}]}.`);
    }
    const text = (arg as string).trim();
    if (holdsIdsOf === target) return x;
    if (def?.type === 'string') {
      // Only a text field that actually stores project codes / names (projectCode, timeLogs.qaPersonName).
      const canonical = target === 'tasks' ? await taskCode(text, ctx.engine) : (await ctx.engine.findOneUser(text)).name;
      const stored = await ctx.engine.distinctStrings(ctx.coll, field);
      if (stored.some((s) => s.trim() === canonical)) {
        if (canonical !== text) ctx.notes.push(`${field}: "${text}" = ${canonical}`);
        return canonical;
      }
    }
    const idFields = [
      ...(ctx.coll === target ? ['_id'] : []),
      ...Object.values(ctx.schema.collections[ctx.coll]?.fields ?? {}).filter((f) => f.ref === target).map((f) => f.path),
    ];
    return err(`${macro} stands for a ${target === 'tasks' ? 'task' : 'person'}, but ${ctx.coll}.${field} does not hold ${target} ids. `
      + (idFields.length ? `On ${ctx.coll} use it on ${idFields.join(' or ')}.` : `${ctx.coll} has no field holding ${target} ids: $lookup ${target} or query another collection.`));
  };
  parent[field] = await fix(parent[field]);
}

/** The stored project code for what the user wrote ("rd 655" -> "RD-655"). */
async function taskCode(raw: string, engine: QueryEngine): Promise<string> {
  const want = raw.toUpperCase().replace(/^([A-Z]+)\s*-?\s*(\d+)$/, '$1-$2');
  const code = (await engine.projectCodes()).find((c) => c.toUpperCase() === want);
  return code ?? err(`No task with project code "${raw}".`);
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
      const flags = typeof v['$options'] === 'string' ? v['$options'] : '';
      let re: RegExp;
      try { re = new RegExp(v['$regex'], flags); } catch { return err(`Invalid regex "${v['$regex']}" on ${ctx.coll}.${field}.`); }
      const known = await ctx.engine.distinctStrings(ctx.coll, field);
      // Stored values may carry stray whitespace ("\thttps://…"): compare trimmed too.
      if (known.length > 0 && !known.some((k) => re.test(k) || re.test(k.trim()))) {
        // A list of known values (status, region…): the pattern is wrong. Free text / names: "nothing matches" can be
        // the true answer, so the query runs and the empty-result check decides.
        if (isEnum) err(`Regex "${v['$regex']}" on ${ctx.coll}.${field} matched no stored values. Stored values: ${known.slice(0, 25).join(' | ')}.`);
        ctx.notes.push(`${field}: no stored value matches /${v['$regex']}/`);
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
