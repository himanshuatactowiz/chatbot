import type { Db, Document, ObjectId } from 'mongodb';
import { z } from 'zod';
import { CATALOG, ENTITY_NAMES, type EntityDef, type EntityName, type FieldDef } from './catalog.js';
import { arr, date, idStr, str } from '../util.js';
import { CONCEPTS, OVERDUE_PHRASES } from './concepts.js';
import { GLOSSARY } from './glossary.js';
import { SemanticMatcher, confident } from './semantic.js';

/** Thrown for bad tool input. The message is fed back to the LLM so it can repair the call. */
export class ToolInputError extends Error {
  /** When set: the user's word that couldn't be resolved and the closest real values, offered back as "Did you mean…?". */
  constructor(message: string, readonly suggest?: { term: string; options: string[] }) { super(message); }
}

/**
 * The question itself is ambiguous (e.g. two people called Ajay). Retrying the model can't fix that, so the graph
 * stops and asks the user instead of guessing.
 */
export class ClarifyError extends ToolInputError {
  constructor(readonly question: string, readonly options: string[]) { super(`${question} Options: ${options.join(' | ')}`); }
}

const Scalar = z.union([z.string(), z.number(), z.boolean()]);

export const FilterSchema = z.object({
  field: z.string().describe('Field name from the catalog for this entity'),
  op: z.enum(['eq', 'ne', 'in', 'contains', 'gt', 'gte', 'lt', 'lte', 'exists']).default('eq'),
  value: z.union([Scalar, z.array(Scalar)]).describe('For user fields use the person NAME; for dates use YYYY-MM-DD'),
});
export type Filter = z.infer<typeof FilterSchema>;

const OP_ALIASES: Record<string, string> = {
  '=': 'eq', '==': 'eq', '===': 'eq', equals: 'eq', equal: 'eq', is: 'eq', $eq: 'eq',
  '!=': 'ne', '!==': 'ne', not: 'ne', neq: 'ne', $ne: 'ne',
  like: 'contains', includes: 'contains', has: 'contains', regex: 'contains', $regex: 'contains',
  '>': 'gt', $gt: 'gt', '>=': 'gte', $gte: 'gte', '<': 'lt', $lt: 'lt', '<=': 'lte', $lte: 'lte',
  $in: 'in', $exists: 'exists',
};

/** Small models often emit near-valid filters. Repair the common mistakes instead of failing the question. */
export function normalizeFilter(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const r = raw as Record<string, unknown>;
  const field = r['field'] ?? r['name'] ?? r['key'] ?? r['column'];
  let op = r['op'] ?? r['operator'] ?? r['operation'] ?? r['comparison'];
  let value: unknown = r['value'] ?? r['val'] ?? r['values'];
  if (typeof op === 'string') { const k = op.trim().toLowerCase(); op = OP_ALIASES[k] ?? k; }
  // value like {"$eq":"Terminated"} / {"eq":"x"} / {"value":"x"}
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 1) {
      const [k, v] = entries[0] as [string, unknown];
      const aliased = OP_ALIASES[k.toLowerCase()] ?? k.toLowerCase();
      if (aliased !== 'value' && ['eq', 'ne', 'in', 'contains', 'gt', 'gte', 'lt', 'lte', 'exists'].includes(aliased)) op = op ?? aliased;
      value = v;
    }
  }
  // "is empty / is null" in any spelling -> exists:false ; "not null" -> exists:true
  const nullish = value === null || value === undefined || (typeof value === 'string' && ['null', 'none', 'empty', 'nil', 'undefined', 'n/a', ''].includes(value.trim().toLowerCase()));
  if (nullish && field !== undefined && op !== 'in') {
    return op === 'ne' ? { field, op: 'exists', value: true } : { field, op: 'exists', value: false };
  }
  if (typeof value === 'string' && (op === undefined || op === 'eq')) {
    const m = /^(>=|<=|>|<|!=)\s*(.+)$/.exec(value.trim()); // ">= 5" in the value
    if (m) { op = OP_ALIASES[m[1] as string]; value = m[2]; }
  }
  return { field, ...(op !== undefined ? { op } : {}), value };
}

/** Normalises the `filters` argument of any tool call (array, single object, or JSON string). */
export function normalizeArgs(args: unknown): unknown {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  const a = { ...(args as Record<string, unknown>) };
  if (typeof a['entity'] === 'string') a['entity'] = ENTITY_ALIASES[loose(a['entity'])] ?? a['entity'];
  let f = a['filters'];
  if (typeof f === 'string') { try { f = JSON.parse(f) as unknown; } catch { f = undefined; } }
  if (f === null) f = [];
  if (f !== undefined) a['filters'] = (Array.isArray(f) ? f : [f]).map(normalizeFilter);
  return a;
}

export const FILTER_HINT = 'Each filter must look like {"field": "<catalog field>", "op": "eq", "value": "<text, number or true/false>"} — value must not be null or an object.';

export const EntitySchema = z.enum(ENTITY_NAMES);

export interface GroupSpec {
  field: string;
  bucket?: 'day' | 'month' | 'year' | undefined;
}

export interface Row { key: string; count: number; value?: number; /** domains behind a task count */ domains?: number }

/** Words small models use for fields. Only applied when the target field exists on the entity. */
const ENTITY_ALIASES: Record<string, string> = {
  task: 'tasks', project: 'tasks', projects: 'tasks', taskrecords: 'tasks',
  domain: 'domains', website: 'domains', websites: 'domains', site: 'domains', sites: 'domains', target: 'domains', targets: 'domains',
  user: 'users', employee: 'users', employees: 'users', people: 'users', person: 'users', staff: 'users', member: 'users', members: 'users', teammembers: 'users', team: 'users',
  qarecord: 'qa', qarecords: 'qa', qadata: 'qa', qadatas: 'qa', qareview: 'qa', qareviews: 'qa', qualityassurance: 'qa',
  annotation: 'annotations', activitylog: 'activity', activitylogs: 'activity', activities: 'activity', log: 'activity', logs: 'activity', audit: 'activity',
};

/** Words small models use for fields -> candidate catalog fields (the first one that exists on the entity wins). */
const FIELD_SYNONYMS: Record<string, string | string[]> = {
  due: 'targetDate', duedate: 'targetDate', deadline: 'targetDate', target: 'targetDate', targetdate: 'targetDate',
  completed: 'completeDate', completion: 'completeDate', completiondate: 'completeDate', completedat: 'completeDate', finished: 'completeDate', finishdate: 'completeDate', completedon: 'completeDate',
  created: 'createdAt', createdon: 'createdAt', createddate: 'createdAt', creationdate: 'createdAt',
  assigned: ['assignDate', 'taskAssignedDate'], assigneddate: ['assignDate', 'taskAssignedDate'], assigndate: ['assignDate', 'taskAssignedDate'],
  developer: 'developers', dev: 'developers', assignee: 'developers',
  tl: 'assignedToTL', teamlead: 'assignedToTL', lead: 'assignedToTL',
  manager: 'assignedToManager', creator: 'assignedBy', createdby: 'assignedBy',
  code: 'projectCode', project: 'projectCode', projectcode: 'projectCode', taskcode: 'projectCode', taskid: 'projectCode',
  website: 'name', domain: 'name', domainname: 'name', url: 'name',
  country: 'Region', region: 'Region', platform: 'typeOfPlatform', industry: 'industryType', type: 'taskType', outcome: 'qaOutcome',
  state: 'status', stage: 'status', domainstatus: 'status', taskstatus: 'status',
};

/**
 * Entities whose fields can be borrowed by a linked entity. Users say "tasks" for what is stored per domain
 * (status, region, developers, target date…), so a domain field on a task question is resolved through domains.taskId,
 * and a task field on a domain/activity question is resolved through the parent task.
 */
const RELATED: Partial<Record<EntityName, EntityName>> = { tasks: 'domains', domains: 'tasks', activity: 'tasks' };

export interface Located { entity: EntityName; name: string; def: FieldDef }
export interface Orphans { domains: ObjectId[]; domainNames: string[]; qa: ObjectId[] }
export interface MatchResult {
  match: Document;
  applied: string[];
  /** Set when a task query used domain fields: the domain-level condition (to also report matching domains). */
  domainMatch?: Document;
}

const escapeRe =(s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const loose = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
/** loose + singular: "Team Leads" and "team lead" compare equal. */
const stem = (s: string): string => { const l = loose(s); return l.length > 3 && l.endsWith('s') ? l.slice(0, -1) : l; };

export class QueryEngine {
  private enumCache = new Map<string, Promise<string[]>>();
  private userList: { id: ObjectId; name: string }[] | undefined;
  private userMap: Map<string, string> | undefined;
  private taskMap: Map<string, string> | undefined;
  private readonly semantic = new SemanticMatcher();

  constructor(private readonly db: Db) {}

  private readonly clearListeners: (() => void)[] = [];
  /** Lets caches built on top of the engine (e.g. the extractor's vocabulary) reset with it. */
  onClear(fn: () => void): void { this.clearListeners.push(fn); }

  /** Call after the DB may have changed (e.g. after /reindex). */
  clearCaches(): void {
    this.clearListeners.forEach((fn) => fn());
    this.enumCache.clear();
    this.semantic.clear();
    this.userList = undefined; this.userMap = undefined; this.taskMap = undefined;
    this.orphanCache = undefined;
    this.domainNames = undefined;
  }

  // ---------- data integrity: records whose parent was deleted ----------
  private orphanCache: Promise<Orphans> | undefined;

  /**
   * Domains whose task no longer exists (or that have no task), and QA records whose domain no longer exists or is
   * such an orphan. The application deletes tasks without deleting their domains, so these records linger in the
   * collections; the app's own screens reach domains through their task and never show them. Every count, list and
   * breakdown excludes them so numbers match the dashboard. Computed once and cached (cleared on reindex).
   */
  orphans(): Promise<Orphans> {
    this.orphanCache ??= (async () => {
      const taskIds = await this.db.collection('tasks').distinct('_id');
      // $nin also matches a missing/null taskId.
      const domains = (await this.coll('domains').find({ taskId: { $nin: taskIds } }, { projection: { _id: 1, name: 1 } }).toArray());
      const liveDomainIds = await this.coll('domains').distinct('_id', domains.length ? { _id: { $nin: domains.map((d) => d['_id']) } } : {});
      const qa = await this.coll('qa').find({ domainId: { $nin: liveDomainIds } }, { projection: { _id: 1 } }).toArray();
      return {
        domains: domains.map((d) => d['_id'] as ObjectId),
        domainNames: domains.map((d) => str(d['name']) ?? '(no name)'),
        qa: qa.map((q) => q['_id'] as ObjectId),
      };
    })();
    this.orphanCache.catch(() => { this.orphanCache = undefined; });
    return this.orphanCache;
  }

  /** Mongo condition that leaves out orphaned records of `entity` (undefined when it has none). */
  async liveClause(entity: EntityName): Promise<Document | undefined> {
    const o = await this.orphans();
    const ids = entity === 'domains' ? o.domains : entity === 'qa' ? o.qa : [];
    return ids.length ? { _id: { $nin: ids } } : undefined;
  }

  /** `match` restricted to live records of `entity`. */
  async live(entity: EntityName, match: Document): Promise<Document> {
    const c = await this.liveClause(entity);
    return c ? (Object.keys(match).length ? { $and: [match, c] } : c) : match;
  }

  /** Plain-language description of the integrity rules currently in effect (for explanations). */
  async dataRules(): Promise<string[]> {
    const o = await this.orphans();
    const rules: string[] = [];
    if (o.domains.length) rules.push(`${o.domains.length} domain record(s) belong to a task that was deleted (${o.domainNames.slice(0, 5).join(', ')}); they are left out of every count and list, as the app's dashboard does.`);
    if (o.qa.length) rules.push(`${o.qa.length} QA record(s) belong to a deleted domain or to such an orphaned domain; they are left out too.`);
    return rules;
  }

  // ---------- reference data ----------
  private usersLoading: Promise<{ id: ObjectId; name: string }[]> | undefined;
  async users(): Promise<{ id: ObjectId; name: string }[]> {
    if (this.userList) return this.userList;
    // Concurrent first callers share one query.
    this.usersLoading ??= (async () => {
      const rows = await this.db.collection('users').find({}, { projection: { name: 1 } }).toArray();
      const list = rows.flatMap((r) => (typeof r['name'] === 'string' ? [{ id: r['_id'] as ObjectId, name: r['name'] }] : []));
      this.userList = list;
      this.userMap = new Map(list.map((u) => [u.id.toHexString(), u.name]));
      return list;
    })().finally(() => { this.usersLoading = undefined; });
    return this.usersLoading;
  }
  async userName(id: unknown): Promise<string> {
    await this.users();
    const k = idStr(id);
    return (k && this.userMap?.get(k)) || 'Unknown user';
  }
  async taskCode(id: unknown): Promise<string> {
    if (!this.taskMap) {
      const rows = await this.db.collection('tasks').find({}, { projection: { projectCode: 1 } }).toArray();
      this.taskMap = new Map(rows.map((r) => [(r['_id'] as ObjectId).toHexString(), str(r['projectCode']) ?? 'NO-CODE']));
    }
    const k = idStr(id);
    return (k && this.taskMap.get(k)) || 'unknown task';
  }

  /** Task _id for a project code ("RD-652", case-insensitive). */
  async findTask(code: string): Promise<ObjectId> {
    const c = code.trim().toUpperCase().replace(/^(RD|OPS)\s*-?\s*(\d+)$/, '$1-$2');
    const row = await this.db.collection('tasks').findOne({ projectCode: { $regex: `^${escapeRe(c)}$`, $options: 'i' } }, { projection: { _id: 1 } });
    if (!row) throw new ToolInputError(`No task with project code "${code}".`);
    return row['_id'] as ObjectId;
  }

  private domainNames: Map<string, string> | undefined;
  /**
   * Readable label for an id found in a query result: a user's name, a task's project code, a domain's name, else the
   * hex id. Lets query results group by "$developers" or "$taskId" and still show names.
   */
  async idLabel(id: unknown): Promise<string> {
    const k = idStr(id);
    if (!k) return String(id);
    await this.users();
    const user = this.userMap?.get(k);
    if (user) return user;
    if (!this.taskMap) await this.taskCode(id);
    const task = this.taskMap?.get(k);
    if (task) return task;
    if (!this.domainNames) {
      const rows = await this.db.collection('domains').find({}, { projection: { name: 1 } }).toArray();
      this.domainNames = new Map(rows.map((r) => [(r['_id'] as ObjectId).toHexString(), str(r['name']) ?? k]));
    }
    return this.domainNames.get(k) ?? k;
  }

  async findUsers(name: string): Promise<{ id: ObjectId; name: string }[]> {
    const all = await this.users();
    const q = loose(name);
    if (!q) throw new ToolInputError('Empty person name.');
    const exact = all.filter((u) => loose(u.name) === q);
    if (exact.length) return exact;
    const parts = name.toLowerCase().split(/\s+/).filter(Boolean);
    // Whole-word matches first ("Ajay" -> "Ajay Chauhan", not "Ajaykumar"), then substrings.
    const words = (u: { name: string }): string[] => u.name.toLowerCase().split(/\s+/);
    const byWord = all.filter((u) => parts.every((p) => words(u).includes(p)));
    if (byWord.length) return byWord;
    const hits = all.filter((u) => parts.every((p) => u.name.toLowerCase().includes(p)));
    if (!hits.length) throw new ToolInputError(`No user found matching "${name}".`);
    return hits;
  }

  /**
   * One person for a filter. Several people matching a partial name used to be silently combined into one count;
   * now the user is asked which one they mean.
   */
  async findOneUser(name: string): Promise<{ id: ObjectId; name: string }> {
    const hits = await this.findUsers(name);
    if (hits.length === 1) return hits[0] as { id: ObjectId; name: string };
    const names = hits.map((h) => h.name);
    throw new ClarifyError(`More than one person matches "${name}". Which one do you mean?`, names.slice(0, 8));
  }

  async enumValues(entity: EntityName, field: FieldDef): Promise<string[]> {
    const key = `${entity}.${field.path}`;
    // The promise is cached, so concurrent first requests for the same field share one distinct() call.
    let vals = this.enumCache.get(key);
    if (!vals) {
      vals = this.db.collection((CATALOG[entity] as EntityDef).collection).distinct(field.path)
        .then((raw) => raw.filter((v): v is string => typeof v === 'string' && v.trim() !== ''));
      this.enumCache.set(key, vals);
      vals.catch(() => this.enumCache.delete(key));
    }
    return vals;
  }

  // ---------- semantic resolution ----------
  /**
   * Maps what the user/model said ("Team Lead", "completed", "e commerce") to real stored values:
   * exact -> business glossary -> text containment -> embedding similarity. Otherwise a helpful error.
   */
  async resolveEnum(entity: EntityName, name: string, def: FieldDef, raw: string, known: string[]): Promise<{ values: string[]; note?: string }> {
    const want = stem(raw);
    const gloss = GLOSSARY[def.path] ?? {};

    // A stored value typed exactly ("Under-Development") means just that value…
    const literal = known.filter((k) => k.toLowerCase() === raw.trim().toLowerCase());
    if (literal.length) return { values: literal };
    // …but a business phrase ("under development") covers every value used for that stage.
    const concept = (CONCEPTS[def.path] ?? []).find((c) => c.phrases.some((p) => stem(p) === want));
    const conceptValues = concept ? known.filter((k) => concept.values.includes(k)) : [];
    if (conceptValues.length) return { values: conceptValues, note: `"${raw}" = ${conceptValues.join(' + ')}` };

    // Time words are not a status ("late" used to match the rarely used "delayed" status).
    if (def.path === 'status' && OVERDUE_PHRASES.some((p) => stem(p) === want)) {
      throw new ToolInputError(`"${raw}" means past the target date, not a status. Call delayed_or_overdue_domains instead.`);
    }

    const exact = known.filter((k) => stem(k) === want);
    if (exact.length) return { values: exact };

    const byGlossary = known.filter((k) => (gloss[k] ?? []).some((s) => stem(s) === want));
    if (byGlossary.length) return { values: byGlossary };

    // A recognised value that simply has no records right now ("pending") is an exact zero, not a reason
    // to substitute a different value (it used to fall through to text containment and match "ReviewPending").
    const absent = Object.entries(gloss).find(([k, syn]) => stem(k) === want || syn.some((s) => stem(s) === want));
    if (absent) return { values: [], note: `no records currently have ${name} "${absent[0]}"` };

    if (want.length >= 3) {
      const sub = known.filter((k) => stem(k).length >= 3 && (stem(k).includes(want) || want.includes(stem(k))));
      if (sub.length === 1) return { values: sub, note: `"${raw}" read as "${sub[0]}"` };
      if (sub.length > 1) throw new ClarifyError(`"${raw}" could mean several ${name} values. Which one do you mean?`, sub.slice(0, 8));
    }

    const ranked = await this.semantic.rank(
      `enum:${entity}.${def.path}`,
      known.map((k) => ({ label: k, text: [k, ...(gloss[k] ?? [])].join(', ') })),
      raw,
    );
    const best = confident(ranked);
    if (best) return { values: [best.label], note: `"${raw}" read as "${best.label}" (closest meaning)` };

    const suggestions = ranked.slice(0, 3).filter((r) => r.score >= 0.5).map((r) => r.label);
    throw new ToolInputError(
      `Value "${raw}" is not valid for ${entity}.${name}.${suggestions.length ? ` Did you mean: ${suggestions.join(' | ')}?` : ''} Valid values: ${known.slice(0, 40).join(' | ')}`,
      { term: raw, options: suggestions },
    );
  }

  /** Like field(), but falls back to embedding similarity for unknown field names ("website address" -> name). */
  async fieldSem(entity: EntityName, name: string): Promise<{ name: string; def: FieldDef }> {
    try {
      return this.field(entity, name);
    } catch (e) {
      if (!(e instanceof ToolInputError)) throw e;
      const fields = (CATALOG[entity] as EntityDef).fields;
      const ranked = await this.semantic.rank(
        `field:${entity}`,
        Object.entries(fields).map(([k, v]) => ({ label: k, text: `${k.replace(/([a-z])([A-Z])/g, '$1 $2')}: ${v.description}` })),
        name.replace(/([a-z])([A-Z])/g, '$1 $2'),
      );
      const best = confident(ranked, 0.6, 0.015);
      if (best) return { name: best.label, def: fields[best.label] as FieldDef };
      const hint = ranked.slice(0, 3).filter((r) => r.score >= 0.5).map((r) => r.label);
      throw new ToolInputError(`${e.message}${hint.length ? ` Closest: ${hint.join(', ')}.` : ''}`);
    }
  }

  // ---------- field helpers ----------
  private matchField(entity: EntityName, name: string, withSynonyms: boolean): string | undefined {
    const keys = Object.keys((CATALOG[entity] as EntityDef).fields);
    const hit = keys.find((k) => k.toLowerCase() === name.toLowerCase()) ?? keys.find((k) => loose(k) === loose(name));
    if (hit || !withSynonyms) return hit;
    const syn = FIELD_SYNONYMS[loose(name)];
    const wanted = syn === undefined ? [] : Array.isArray(syn) ? syn : [syn];
    return wanted.find((w) => keys.includes(w));
  }

  field(entity: EntityName, name: string): { name: string; def: FieldDef } {
    const fields = (CATALOG[entity] as EntityDef).fields;
    const hit = this.matchField(entity, name, false) ?? this.matchField(entity, name, true);
    if (!hit) {
      const rel = RELATED[entity];
      const elsewhere = rel && (this.matchField(rel, name, false) ?? this.matchField(rel, name, true));
      throw new ToolInputError(`Unknown field "${name}" for entity "${entity}".${elsewhere ? ` "${elsewhere}" is a field of "${rel}" — use entity "${rel}".` : ''} Valid fields: ${Object.keys(fields).join(', ')}`);
    }
    return { name: hit, def: fields[hit] as FieldDef };
  }

  /**
   * Finds where a field lives: on the entity itself, else on its linked entity (tasks <-> domains), else by
   * embedding similarity on the entity. Exact/synonym matches on either side beat a fuzzy guess on one side.
   * `prefer` puts another entity first (used when a task question is answered from the domains collection).
   */
  /** Like locate() but without the fuzzy (embedding) step: undefined when the name isn't a real field or synonym. */
  locateExact(entity: EntityName, name: string): Located | undefined {
    for (const withSynonyms of [false, true]) {
      for (const e of [entity, RELATED[entity]].filter((x): x is EntityName => x !== undefined)) {
        const hit = this.matchField(e, name, withSynonyms);
        if (hit) return { entity: e, name: hit, def: (CATALOG[e] as EntityDef).fields[hit] as FieldDef };
      }
    }
    return undefined;
  }

  async locate(entity: EntityName, name: string, prefer?: EntityName): Promise<Located> {
    const order = (prefer && prefer !== entity ? [prefer, entity] : [entity, RELATED[entity]]).filter((e): e is EntityName => e !== undefined);
    for (const withSynonyms of [false, true]) {
      for (const e of order) {
        const hit = this.matchField(e, name, withSynonyms);
        if (hit) return { entity: e, name: hit, def: (CATALOG[e] as EntityDef).fields[hit] as FieldDef };
      }
    }
    return { entity, ...(await this.fieldSem(entity, name)) };
  }

  // ---------- filters -> mongo match ----------
  async buildMatch(entity: EntityName, filters: Filter[], opts: { prefer?: EntityName; cross?: boolean } = {}): Promise<MatchResult> {
    const clauses: Document[] = [];
    const applied: string[] = [];
    const foreign: Filter[] = [];
    let foreignEntity: EntityName | undefined;
    for (const flt of filters) {
      const loc = opts.cross === false ? { entity, ...(await this.fieldSem(entity, flt.field)) } : await this.locate(entity, flt.field, opts.prefer);
      if (loc.entity !== entity) { foreign.push({ ...flt, field: loc.name }); foreignEntity = loc.entity; continue; }
      const { clause, note } = await this.clause(entity, loc.name, loc.def, flt);
      clauses.push(clause);
      applied.push(`${loc.name} ${flt.op} ${JSON.stringify(flt.value)}${note ? ` (${note})` : ''}`);
    }
    // Records whose parent was deleted are not part of the live data (the app's dashboard doesn't count them).
    const live = await this.liveClause(entity);
    if (live) clauses.push(live);
    let domainMatch: Document | undefined;
    if (foreignEntity && foreign.length) {
      const sub = await this.buildMatch(foreignEntity, foreign, { cross: false });
      if (entity === 'tasks') {
        // Domain condition on a task question -> tasks that have at least one such domain.
        const ids = await this.coll('domains').distinct('taskId', sub.match);
        clauses.push({ _id: { $in: ids } });
        applied.push(...sub.applied.map((a) => `domain ${a}`));
        domainMatch = sub.match;
      } else {
        // Task condition on a domain/activity question -> records whose parent task matches.
        const link = (CATALOG[entity] as EntityDef).taskLink;
        if (!link) throw new ToolInputError(`Entity "${entity}" is not linked to tasks.`);
        const ids = (await this.coll('tasks').find(sub.match, { projection: { _id: 1 } }).toArray()).map((r) => r['_id'] as ObjectId);
        clauses.push({ [link]: { $in: ids } });
        applied.push(...sub.applied.map((a) => `task ${a}`));
      }
    }
    return { match: clauses.length ? { $and: clauses } : {}, applied, ...(domainMatch ? { domainMatch } : {}) };
  }

  private async clause(entity: EntityName, name: string, def: FieldDef, flt: Filter): Promise<{ clause: Document; note?: string }> {
    const { op, value } = flt;
    const values = Array.isArray(value) ? value : [value];
    const path = def.path;
    if (op === 'exists') {
      const want = value === true || String(value).toLowerCase() === 'true';
      return { clause: want ? { [path]: { $ne: null } } : { [path]: null } }; // { path: null } matches missing OR null
    }

    switch (def.kind) {
      case 'number': {
        const n = values.map(Number);
        if (n.some(Number.isNaN)) throw new ToolInputError(`Field "${name}" needs a numeric value.`);
        return { clause: this.cmp(path, op, n) };
      }
      case 'boolean': {
        const b = values.map((v) => v === true || String(v).toLowerCase() === 'true' || String(v).toLowerCase() === 'yes');
        return { clause: op === 'ne' ? { [path]: { $ne: b[0] } } : { [path]: b[0] } };
      }
      case 'date': {
        const d = values.map((v) => new Date(String(v)));
        if (d.some((x) => Number.isNaN(x.getTime()))) throw new ToolInputError(`Field "${name}" needs dates as YYYY-MM-DD.`);
        const first = d[0] as Date;
        if (op === 'eq') { const next = new Date(first.getTime() + 86_400_000); return { clause: { [path]: { $gte: first, $lt: next } } }; }
        return { clause: this.cmp(path, op, d) };
      }
      case 'user': {
        const ids: ObjectId[] = [];
        const names = new Set<string>();
        for (const v of values) { const u = await this.findOneUser(String(v)); ids.push(u.id); names.add(u.name); }
        const note = `matched ${[...names].join(', ')}`;
        return { clause: op === 'ne' ? { [path]: { $nin: ids } } : { [path]: { $in: ids } }, note };
      }
      case 'taskcode': {
        const ids: ObjectId[] = [];
        for (const v of values) {
          const rows = await this.db.collection('tasks').find({ projectCode: { $regex: op === 'contains' ? escapeRe(String(v)) : `^${escapeRe(String(v))}$`, $options: 'i' } }, { projection: { _id: 1 } }).toArray();
          ids.push(...rows.map((r) => r['_id'] as ObjectId));
        }
        if (!ids.length) throw new ToolInputError(`No task found with project code "${values.join(', ')}".`);
        return { clause: op === 'ne' ? { [path]: { $nin: ids } } : { [path]: { $in: ids } } };
      }
      case 'enum': {
        if (op === 'contains') return { clause: { [path]: { $regex: escapeRe(String(values[0])), $options: 'i' } } };
        const known = await this.enumValues(entity, def);
        const chosen = new Set<string>();
        const notes: string[] = [];
        for (const v of values) {
          const r = await this.resolveEnum(entity, name, def, String(v), known);
          r.values.forEach((x) => chosen.add(x));
          if (r.note) notes.push(r.note);
        }
        const list = [...chosen];
        return { clause: op === 'ne' ? { [path]: { $nin: list } } : { [path]: { $in: list } }, note: [list.length ? `matched ${list.join(' | ')}` : '', ...notes].filter(Boolean).join('; ') };
      }
      case 'string':
      default: {
        const v = String(values[0]);
        if (op === 'contains') return { clause: { [path]: { $regex: escapeRe(v), $options: 'i' } } };
        if (op === 'ne') return { clause: { [path]: { $not: { $regex: `^${escapeRe(v)}$`, $options: 'i' } } } };
        if (op === 'in') return { clause: { [path]: { $in: values.map((x) => new RegExp(`^${escapeRe(String(x))}$`, 'i')) } } };
        return { clause: { [path]: { $regex: `^${escapeRe(v)}$`, $options: 'i' } } };
      }
    }
  }

  private cmp(path: string, op: Filter['op'], vals: (number | Date)[]): Document {
    switch (op) {
      case 'ne': return { [path]: { $ne: vals[0] } };
      case 'in': return { [path]: { $in: vals } };
      case 'gt': return { [path]: { $gt: vals[0] } };
      case 'gte': return { [path]: { $gte: vals[0] } };
      case 'lt': return { [path]: { $lt: vals[0] } };
      case 'lte': return { [path]: { $lte: vals[0] } };
      default: return { [path]: vals[0] };
    }
  }

  // ---------- operations ----------
  coll(entity: EntityName) {
    return this.db.collection((CATALOG[entity] as EntityDef).collection);
  }

  async count(entity: EntityName, filters: Filter[]): Promise<{ count: number; applied: string[]; matchingDomains?: number }> {
    const { match, applied, domainMatch } = await this.buildMatch(entity, filters);
    const count = await this.coll(entity).countDocuments(match);
    if (entity !== 'tasks' || !domainMatch) return { count, applied };
    // "How many under-development tasks": also say how many domains that is, since status is per domain.
    const taskIds = await this.coll('tasks').distinct('_id', match);
    const matchingDomains = await this.coll('domains').countDocuments({ $and: [domainMatch, { taskId: { $in: taskIds } }] });
    return { count, applied, matchingDomains };
  }

  private keyExpr(def: FieldDef, bucket: GroupSpec['bucket']): unknown {
    if (def.kind !== 'date') return `$${def.path}`;
    return { $dateToString: { format: { day: '%Y-%m-%d', month: '%Y-%m', year: '%Y' }[bucket ?? 'month'], date: `$${def.path}` } };
  }

  private async keyLabel(def: FieldDef, raw: unknown, bucket?: GroupSpec['bucket']): Promise<string> {
    if (raw === null || raw === undefined || raw === '') return '(none)';
    if (def.kind === 'user') return this.userName(raw);
    if (def.kind === 'taskcode') return this.taskCode(raw);
    if (def.kind === 'date' && raw instanceof Date) return (date(raw) ?? '(none)').slice(0, bucket === 'year' ? 4 : bucket === 'day' ? 10 : 7);
    return String(raw);
  }

  async groupCount(
    entity: EntityName, groupBy: GroupSpec, filters: Filter[],
    opts: { metric?: { field: string; op: 'sum' | 'avg' | 'min' | 'max' } | undefined; limit?: number | undefined; order?: 'desc' | 'asc' | undefined } = {},
  ): Promise<{ rows: Row[]; matchedDocuments: number; applied: string[]; note?: string }> {
    const g = await this.locate(entity, groupBy.field);
    if (g.entity !== entity) {
      if (opts.metric) throw new ToolInputError(`metricField cannot be combined with grouping ${entity} by "${g.name}" (a ${g.entity} field). Drop metricField or use entity "${g.entity}".`);
      return entity === 'tasks' ? this.groupTasksByDomainField(g, groupBy.bucket, filters, opts) : this.groupByTaskField(entity, g, groupBy.bucket, filters, opts);
    }
    const def = g.def;
    const { match, applied } = await this.buildMatch(entity, filters);
    const pipeline: Document[] = [{ $match: match }];
    if (def.kind === 'user') pipeline.push({ $unwind: { path: `$${def.path}`, preserveNullAndEmptyArrays: true } });
    const keyExpr = this.keyExpr(def, groupBy.bucket);
    const acc: Document = { _id: keyExpr, count: { $sum: 1 } };
    let metricName: string | undefined;
    if (opts.metric) {
      const m = await this.fieldSem(entity, opts.metric.field);
      if (m.def.kind !== 'number') throw new ToolInputError(`Metric field "${m.name}" must be numeric.`);
      acc['value'] = { [`$${opts.metric.op}`]: `$${m.def.path}` };
      metricName = m.name;
    }
    pipeline.push({ $group: acc }, { $sort: { [metricName ? 'value' : 'count']: opts.order === 'asc' ? 1 : -1, _id: 1 } }, { $limit: Math.min(opts.limit ?? 50, 200) });
    const raw = await this.coll(entity).aggregate(pipeline).toArray();
    const rows: Row[] = [];
    for (const r of raw) {
      const row: Row = { key: await this.keyLabel(def, r['_id']), count: r['count'] as number };
      if (metricName && typeof r['value'] === 'number') row.value = Math.round(r['value'] * 100) / 100;
      rows.push(row);
    }
    return { rows, matchedDocuments: await this.coll(entity).countDocuments(match), applied };
  }

  /** "Tasks by status": groups domains by the field and counts DISTINCT tasks per group (plus domains). */
  private async groupTasksByDomainField(
    g: Located, bucket: GroupSpec['bucket'], filters: Filter[], opts: { limit?: number | undefined; order?: 'desc' | 'asc' | undefined },
  ): Promise<{ rows: Row[]; matchedDocuments: number; applied: string[]; note: string }> {
    const { match, applied } = await this.buildMatch('domains', filters, { prefer: 'tasks' });
    const pipeline: Document[] = [{ $match: match }];
    if (g.def.kind === 'user') pipeline.push({ $unwind: { path: `$${g.def.path}`, preserveNullAndEmptyArrays: true } });
    pipeline.push(
      { $group: { _id: { k: this.keyExpr(g.def, bucket), t: '$taskId' }, d: { $sum: 1 } } },
      { $group: { _id: '$_id.k', count: { $sum: 1 }, domains: { $sum: '$d' } } },
      { $sort: { count: opts.order === 'asc' ? 1 : -1, _id: 1 } },
      { $limit: Math.min(opts.limit ?? 50, 200) },
    );
    const raw = await this.coll('domains').aggregate(pipeline).toArray();
    const rows: Row[] = [];
    for (const r of raw) rows.push({ key: await this.keyLabel(g.def, r['_id']), count: r['count'] as number, domains: r['domains'] as number });
    return {
      rows, applied,
      matchedDocuments: (await this.coll('domains').distinct('taskId', match)).length,
      note: `"${g.name}" is stored per domain, so each count is the number of tasks with at least one domain in that group; a task with domains in several groups is counted in each.`,
    };
  }

  /** "Domains by department": groups records by a field of their parent task. */
  private async groupByTaskField(
    entity: EntityName, g: Located, bucket: GroupSpec['bucket'], filters: Filter[], opts: { limit?: number | undefined; order?: 'desc' | 'asc' | undefined },
  ): Promise<{ rows: Row[]; matchedDocuments: number; applied: string[]; note: string }> {
    const link = (CATALOG[entity] as EntityDef).taskLink;
    if (!link) throw new ToolInputError(`Entity "${entity}" is not linked to tasks; "${g.name}" is a tasks field.`);
    const { match, applied } = await this.buildMatch(entity, filters);
    const perTask = await this.coll(entity).aggregate([{ $match: match }, { $group: { _id: `$${link}`, n: { $sum: 1 } } }]).toArray();
    const tasks = await this.coll('tasks').find({ _id: { $in: perTask.map((r) => r['_id'] as ObjectId) } }, { projection: { [g.def.path]: 1 } }).toArray();
    const valueOf = new Map(tasks.map((t) => [idStr(t['_id']) ?? '', getPath(t, g.def.path)]));
    const acc = new Map<string, number>();
    for (const r of perTask) {
      const v = valueOf.get(idStr(r['_id']) ?? '');
      const keys = g.def.kind === 'user' ? (arr(v).length ? arr(v) : [null]) : [v];
      for (const k of keys) {
        const label = await this.keyLabel(g.def, k, bucket);
        acc.set(label, (acc.get(label) ?? 0) + (r['n'] as number));
      }
    }
    const dir = opts.order === 'asc' ? 1 : -1;
    const rows = [...acc].map(([key, count]) => ({ key, count }))
      .sort((a, b) => dir * (a.count - b.count) || a.key.localeCompare(b.key))
      .slice(0, Math.min(opts.limit ?? 50, 200));
    return { rows, applied, matchedDocuments: await this.coll(entity).countDocuments(match), note: `Grouped by the parent task's "${g.name}".` };
  }

  async stat(
    entity: EntityName, fieldName: string, op: 'sum' | 'avg' | 'min' | 'max', filters: Filter[], prefer?: EntityName,
  ): Promise<{ value: number | null; n: number; applied: string[]; entity: EntityName }> {
    const loc = await this.locate(entity, fieldName, prefer);
    // A per-domain number asked about tasks (e.g. "average delays of R&D tasks") is computed over their domains.
    if (loc.entity !== entity && entity === 'tasks') return this.stat('domains', fieldName, op, filters, 'tasks');
    if (loc.entity !== entity) throw new ToolInputError(`Field "${loc.name}" belongs to "${loc.entity}"; use entity "${loc.entity}".`);
    const { def, name } = loc;
    if (def.kind !== 'number' && def.kind !== 'date') throw new ToolInputError(`Field "${name}" is not numeric/date.`);
    const { match, applied } = await this.buildMatch(entity, filters, prefer ? { prefer } : {});
    const r = await this.coll(entity).aggregate([{ $match: match }, { $group: { _id: null, v: { [`$${op}`]: `$${def.path}` }, n: { $sum: 1 } } }]).toArray();
    const v = r[0]?.['v'];
    return { value: v instanceof Date ? (date(v) as unknown as number) : typeof v === 'number' ? Math.round(v * 100) / 100 : null, n: (r[0]?.['n'] as number | undefined) ?? 0, applied, entity };
  }

  async list(
    entity: EntityName, filters: Filter[], fields: string[], limit: number,
    sort?: { field: string; direction: 'asc' | 'desc' }, prefer?: EntityName,
  ): Promise<{ rows: Record<string, unknown>[]; total: number; applied: string[]; entity: EntityName; note?: string; distinctTasks?: number }> {
    const locs = await Promise.all(fields.map((f) => this.locate(entity, f, prefer)));
    // Listing tasks with a per-domain column (status, region…) -> one row per domain, with its task's columns.
    const perDomain = locs.find((l) => l.entity === 'domains');
    if (entity === 'tasks' && perDomain) {
      const cols = [...new Set(['projectCode', 'name', ...locs.map((l) => l.name)])].slice(0, 10);
      const r = await this.list('domains', filters, cols, limit, sort, 'tasks');
      return { ...r, note: `Listed one row per domain, because "${perDomain.name}" is stored per domain, not per task.` };
    }
    const { match, applied } = await this.buildMatch(entity, filters, prefer ? { prefer } : {});
    const link = (CATALOG[entity] as EntityDef).taskLink;
    const own = locs.filter((l) => l.entity === entity);
    const fromTask = locs.filter((l) => l.entity === 'tasks' && l.entity !== entity && link);
    const projection: Document = {};
    for (const l of own) projection[l.def.path] = 1;
    if (fromTask.length && link) projection[link] = 1;
    let cursor = this.coll(entity).find(match, { projection });
    let note: string | undefined;
    if (sort) {
      const s = await this.locate(entity, sort.field);
      if (s.entity === entity) cursor = cursor.sort({ [s.def.path]: sort.direction === 'asc' ? 1 : -1 });
      else note = `Not sorted: "${s.name}" is a ${s.entity} field.`;
    }
    const raw = await cursor.limit(Math.min(limit, 50)).toArray();
    // Columns that live on the parent task are read from tasks in one query.
    const parents = new Map<string, Document>();
    if (fromTask.length && link) {
      const ids = raw.map((r) => r[link] as ObjectId).filter((x) => x !== undefined && x !== null);
      const proj: Document = {};
      for (const l of fromTask) proj[l.def.path] = 1;
      for (const t of await this.coll('tasks').find({ _id: { $in: ids } }, { projection: proj }).toArray()) parents.set(idStr(t['_id']) ?? '', t);
    }
    const rows: Record<string, unknown>[] = [];
    for (const r of raw) {
      const row: Record<string, unknown> = {};
      for (const l of locs) {
        const src = l.entity === entity ? r : (link && parents.get(idStr(r[link]) ?? '')) || {};
        row[l.name] = await this.cell(l.def, getPath(src, l.def.path));
      }
      rows.push(row);
    }
    const distinctTasks = entity === 'domains' && prefer === 'tasks' ? (await this.coll('domains').distinct('taskId', match)).length : undefined;
    return { rows, total: await this.coll(entity).countDocuments(match), applied, entity, ...(note ? { note } : {}), ...(distinctTasks !== undefined ? { distinctTasks } : {}) };
  }

  private async cell(def: FieldDef, v: unknown): Promise<unknown> {
    if (def.kind === 'user') return Promise.all(arr(v).map((x) => this.userName(x)));
    if (def.kind === 'taskcode') return this.taskCode(v);
    if (def.kind === 'date') return date(v) ?? null;
    return typeof v === 'string' && v.length > 200 ? v.slice(0, 200) + '…' : v ?? null;
  }
}

function getPath(o: Document, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, k) => (acc && typeof acc === 'object' ? (acc as Document)[k] : undefined), o);
}
