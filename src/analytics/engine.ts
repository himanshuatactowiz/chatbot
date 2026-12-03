import type { Db, Document, ObjectId } from 'mongodb';
import type { CollectionName } from '../db/projections.js';
import { loadSchema, scanSchema, type ScannedSchema } from '../db/schema-scan.js';
import { idStr, str } from '../util.js';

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

export interface Orphans { domains: ObjectId[]; domainNames: string[]; qa: ObjectId[] }

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const loose = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
/** How old a schema scan (and its stored value lists) may get before it is refreshed in the background. */
const SCHEMA_MAX_AGE_MS = 60 * 60_000;
/** How long the list of orphaned records (deleted task -> its domains and QA records) is reused. */
const ORPHANS_MAX_AGE_MS = 10 * 60_000;
/** How long people / project codes / websites / id->name maps are reused before they are read again. */
const REFS_MAX_AGE_MS = 10 * 60_000;

/** A website (domain record) as people type it: no protocol, no "www.", no trailing slash, lower case. */
export const siteKey = (s: string): string => s.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
export interface Site { name: string; key: string; task: string }

/** Dice coefficient over character bigrams (0..1) for string similarity without external embeddings. */
function bigramSimilarity(a: string, b: string): number {
  const x = a.toLowerCase().trim();
  const y = b.toLowerCase().trim();
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return x === y ? 1 : 0;
  const bigrams = (s: string): Map<string, number> => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const bg = s.slice(i, i + 2);
      m.set(bg, (m.get(bg) ?? 0) + 1);
    }
    return m;
  };
  const bx = bigrams(x);
  const by = bigrams(y);
  let hits = 0;
  for (const [bg, count] of bx) {
    hits += Math.min(count, by.get(bg) ?? 0);
  }
  return (2 * hits) / (x.length - 1 + (y.length - 1));
}

export class QueryEngine {
  private schemaPromise: Promise<ScannedSchema> | undefined;
  private distinctCache = new Map<string, Promise<string[]>>();
  private userList: { id: ObjectId; name: string }[] | undefined;
  private userMap: Map<string, string> | undefined;
  private taskMap: Map<string, string> | undefined;
  private codeList: string[] | undefined;

  constructor(private readonly db: Db) {}

  private readonly clearListeners: (() => void)[] = [];
  /** Lets caches built on top of the engine (e.g. the extractor's vocabulary) reset with it. */
  onClear(fn: () => void): void { this.clearListeners.push(fn); }

  /** Call after the DB may have changed (e.g. after /reindex). */
  private refsAt = Date.now();
  /** Reference lists (people, project codes, websites, names) are rebuilt after REFS_MAX_AGE_MS: tasks and people are added all day. */
  private expireRefs(): void {
    if (Date.now() - this.refsAt > REFS_MAX_AGE_MS) this.clearCaches();
  }

  clearCaches(): void {
    this.refsAt = Date.now();
    this.clearListeners.forEach((fn) => fn());
    this.schemaPromise = undefined;
    this.distinctCache.clear();
    this.userList = undefined;
    this.userMap = undefined;
    this.taskMap = undefined;
    this.codeList = undefined;
    this.orphanCache = undefined;
    this.domainNames = undefined;
    this.siteList = undefined;
  }

  /** Returns the scanned database schema (loads cached data/schema.json or scans MongoDB once). */
  getSchema(): Promise<ScannedSchema> {
    this.schemaPromise ??= (async () => {
      const cached = loadSchema();
      if (cached) return cached;
      return scanSchema(this.db);
    })();
    this.schemaPromise.catch(() => { this.schemaPromise = undefined; });
    return this.schemaPromise.then((s) => { this.refreshIfOld(s); return s; });
  }

  private refreshing: Promise<unknown> | undefined;
  /**
   * Stored value lists change as people work (new statuses such as "QA Pending" appear). A scan older than
   * SCHEMA_MAX_AGE_MS is redone in the background; the current question keeps using the old one.
   */
  private refreshIfOld(s: ScannedSchema): void {
    if (this.refreshing || Date.now() - Date.parse(s.scannedAt) < SCHEMA_MAX_AGE_MS) return;
    this.refreshing = this.refreshSchema()
      .catch((e: unknown) => console.warn(`schema refresh failed: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => { this.refreshing = undefined; });
  }

  /** Rescans MongoDB and updates data/schema.json. Called on re-index. */
  async refreshSchema(log?: (m: string) => void): Promise<ScannedSchema> {
    const schema = await scanSchema(this.db, log);
    this.schemaPromise = Promise.resolve(schema);
    this.clearListeners.forEach((fn) => fn());
    this.distinctCache.clear();
    return schema;
  }

  // ---------- data integrity: records whose parent was deleted ----------
  private orphanCache: Promise<Orphans> | undefined;
  private orphanAt = 0;

  /**
   * Domains whose task no longer exists (or that have no task), and QA records whose domain no longer exists or is
   * such an orphan. The application deletes tasks without deleting their domains, so these records linger in the
   * collections; the app's own screens reach domains through their task and never show them. Every count, list and
   * breakdown excludes them so numbers match the dashboard. Cached for ORPHANS_MAX_AGE_MS (and cleared on reindex):
   * records created or tasks deleted while the server runs must not be judged by a list from its start-up.
   */
  orphans(): Promise<Orphans> {
    if (this.orphanCache && Date.now() - this.orphanAt > ORPHANS_MAX_AGE_MS) this.orphanCache = undefined;
    this.orphanCache ??= (async () => {
      this.orphanAt = Date.now();
      const taskIds = await this.db.collection('tasks').distinct('_id');
      const domains = await this.db.collection('domains').find({ taskId: { $nin: taskIds } }, { projection: { _id: 1, name: 1 } }).toArray();
      const liveDomainIds = await this.db.collection('domains').distinct('_id', domains.length ? { _id: { $nin: domains.map((d) => d['_id']) } } : {});
      const qa = await this.db.collection('qadatas').find({ domainId: { $nin: liveDomainIds } }, { projection: { _id: 1 } }).toArray();
      return {
        domains: domains.map((d) => d['_id'] as ObjectId),
        domainNames: domains.map((d) => str(d['name']) ?? '(no name)'),
        qa: qa.map((q) => q['_id'] as ObjectId),
      };
    })();
    this.orphanCache.catch(() => { this.orphanCache = undefined; });
    return this.orphanCache;
  }

  /** Mongo condition that leaves out orphaned records of `coll` (undefined when it has none). */
  async liveClause(coll: CollectionName): Promise<Document | undefined> {
    if (coll !== 'domains' && coll !== 'qadatas') return undefined;
    const o = await this.orphans();
    const ids = coll === 'domains' ? o.domains : o.qa;
    return ids.length ? { _id: { $nin: ids } } : undefined;
  }

  /** `match` restricted to live records of `coll`. */
  async live(coll: CollectionName, match: Document): Promise<Document> {
    const c = await this.liveClause(coll);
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
    this.expireRefs();
    if (this.userList) return this.userList;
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
    this.expireRefs();
    if (!this.taskMap) {
      const rows = await this.db.collection('tasks').find({}, { projection: { projectCode: 1 } }).toArray();
      this.taskMap = new Map(rows.map((r) => [(r['_id'] as ObjectId).toHexString(), str(r['projectCode']) ?? 'NO-CODE']));
    }
    const k = idStr(id);
    return (k && this.taskMap.get(k)) || 'unknown task';
  }

  async projectCodes(): Promise<string[]> {
    this.expireRefs();
    if (!this.codeList) {
      const raw = await this.db.collection('tasks').distinct('projectCode');
      this.codeList = raw.filter((v): v is string => typeof v === 'string' && v.trim() !== '');
    }
    return this.codeList;
  }

  /** Task _id for a project code ("RD-652", case-insensitive). */
  async findTask(code: string): Promise<ObjectId> {
    const c = code.trim().toUpperCase().replace(/^([A-Z]+)\s*-?\s*(\d+)$/, '$1-$2');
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

  private siteList: Promise<Site[]> | undefined;
  /** Every domain (website) with its stored name, a comparable key and its task's project code. */
  sites(): Promise<Site[]> {
    this.expireRefs();
    this.siteList ??= (async () => {
      const [rows, live] = await Promise.all([
        this.db.collection('domains').find({}, { projection: { name: 1, taskId: 1 } }).toArray(),
        this.liveClause('domains'),
      ]);
      const dead = new Set(((live?.['_id'] as Document | undefined)?.['$nin'] as ObjectId[] | undefined ?? []).map((i) => i.toHexString()));
      const out: Site[] = [];
      for (const r of rows) {
        const name = typeof r['name'] === 'string' ? r['name'] : '';
        if (!siteKey(name) || dead.has((r['_id'] as ObjectId).toHexString())) continue;
        out.push({ name, key: siteKey(name), task: await this.taskCode(r['taskId']) });
      }
      return out;
    })();
    this.siteList.catch(() => { this.siteList = undefined; });
    return this.siteList;
  }

  /**
   * Stored websites for what the user wrote: the longest stored site the text starts with (tolerates text glued to a
   * URL, "…/sa/en/--give"), else every site under a bare host ("bershka.com"). Empty when nothing matches.
   */
  async findSites(text: string): Promise<Site[]> {
    const key = siteKey(text);
    if (!key.includes('.')) return [];
    const known = await this.sites();
    const prefixOf = known.filter((s) => key === s.key || [`${s.key}/`, `${s.key}-`, `${s.key}?`].some((p) => key.startsWith(p)));
    const longest = Math.max(0, ...prefixOf.map((s) => s.key.length));
    return longest ? prefixOf.filter((s) => s.key.length === longest) : known.filter((s) => s.key.startsWith(key));
  }

  async findUsers(name: string): Promise<{ id: ObjectId; name: string }[]> {
    const all = await this.users();
    const q = loose(name);
    if (!q) throw new ToolInputError('Empty person name.');
    const exact = all.filter((u) => loose(u.name) === q);
    if (exact.length) return exact;
    const parts = name.toLowerCase().split(/\s+/).filter(Boolean);
    const words = (u: { name: string }): string[] => u.name.toLowerCase().split(/\s+/);
    const byWord = all.filter((u) => parts.every((p) => words(u).includes(p)));
    if (byWord.length) return byWord;
    const hits = all.filter((u) => parts.every((p) => u.name.toLowerCase().includes(p)));
    if (!hits.length) throw new ToolInputError(`No user found matching "${name}".`);
    return hits;
  }

  async findOneUser(name: string): Promise<{ id: ObjectId; name: string }> {
    const hits = await this.findUsers(name);
    if (hits.length === 1) return hits[0] as { id: ObjectId; name: string };
    const names = hits.map((h) => h.name);
    throw new ClarifyError(`More than one person matches "${name}". Which one do you mean?`, names.slice(0, 8));
  }

  /** All distinct non-empty string values for `coll.path` in MongoDB (cached). */
  async distinctStrings(coll: CollectionName, path: string): Promise<string[]> {
    const key = `${coll}.${path}`;
    let vals = this.distinctCache.get(key);
    if (!vals) {
      // Live values plus values of the field's list seen in earlier scans (a status with no records today is valid).
      vals = Promise.all([this.db.collection(coll).distinct(path), this.getSchema()])
        .then(([raw, schema]) => [...new Set([
          ...raw.filter((v): v is string => typeof v === 'string' && v.trim() !== ''),
          ...(schema.collections[coll]?.fields[path]?.distinctValues ?? []),
        ])]);
      this.distinctCache.set(key, vals);
      vals.catch(() => this.distinctCache.delete(key));
    }
    return vals;
  }

  /**
   * Resolves a string filter value against real stored values in `coll.path`:
   * exact -> case-insensitive -> similarity over real values (for enums). No glossary.
   */
  async resolveValue(coll: CollectionName, path: string, raw: string, isEnum: boolean): Promise<{ value: string; note?: string; uncertain?: boolean }> {
    const known = await this.distinctStrings(coll, path);
    if (!known.length) return { value: raw };

    if (known.includes(raw)) return { value: raw };

    const trimmed = raw.trim();
    // Stored values may carry stray whitespace ("\thttps://…"): compare trimmed on both sides.
    const ci = known.find((k) => k.trim().toLowerCase() === trimmed.toLowerCase());
    if (ci) return { value: ci, note: `${path} "${raw}" -> "${ci}"` };

    if (!isEnum) {
      const sample = known.slice(0, 12).join(' | ');
      throw new ToolInputError(
        `"${raw}" is not a stored value of ${coll}.${path}. Sample values: ${sample}. (Use $regex for substring matching.)`,
      );
    }

    const wantLoose = loose(trimmed);
    if (wantLoose.length >= 2) {
      const looseHits = known.filter((k) => loose(k) === wantLoose);
      if (looseHits.length === 1) {
        const match = looseHits[0] as string;
        return { value: match, note: `${path} "${raw}" -> "${match}" (fuzzy)`, uncertain: true };
      }
    }

    const scored = known
      .map((k) => ({ label: k, score: bigramSimilarity(trimmed, k) }))
      .sort((a, b) => b.score - a.score);
    const best = scored[0];
    const second = scored[1];
    if (best && best.score >= 0.72 && (!second || best.score - second.score >= 0.08)) {
      return { value: best.label, note: `${path} "${raw}" -> "${best.label}" (fuzzy)`, uncertain: true };
    }

    const suggestions = scored.slice(0, 3).filter((r) => r.score >= 0.4).map((r) => r.label);
    throw new ToolInputError(
      `"${raw}" is not a stored value of ${coll}.${path}.${suggestions.length ? ` Did you mean: ${suggestions.join(' | ')}?` : ''} Valid values: ${known.slice(0, 40).join(' | ')}.`,
      { term: raw, options: suggestions },
    );
  }
}
