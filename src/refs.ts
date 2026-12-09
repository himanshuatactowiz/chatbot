/**
 * Reference data read from MongoDB and cached for a few minutes: people, project codes, websites, stored values,
 * and the records left behind by deleted tasks. Turns what the user typed into real ids and values, and ids in
 * results back into names.
 */
import type { Db, Document, ObjectId } from 'mongodb';
import type { Metric } from './metrics/types.js';

/** The question is ambiguous (two people called Ajay): ask instead of guessing. */
export class ClarifyError extends Error {
  constructor(readonly question: string, readonly options: string[]) { super(question); }
}

/** A name, code or value that doesn't exist. The message is shown to the user (and offered to the model to fix). */
export class UnknownValueError extends Error {
  constructor(message: string, readonly options: string[] = []) { super(message); }
}

export interface Person { id: ObjectId; name: string }
export interface Site { name: string; key: string; taskId: ObjectId }

const MAX_AGE_MS = 10 * 60_000;
/** Collections whose rows are stored as counted (not built by a pipeline): a metric's own stages run on them. */
const STORED = new Set(['domains', 'tasks', 'users', 'qadatas']);
/** Rows with a field expected on a metric before seeing none counts as evidence it cannot have it (fieldApplies). */
const EXPECTED = 3;
const loose = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** A website as people type it: no protocol, no "www.", no trailing slash, lower case. */
export const siteKey = (s: string): string => s.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');

/** Dice coefficient over character bigrams (0..1). */
export function similarity(a: string, b: string): number {
  const x = a.toLowerCase().trim(); const y = b.toLowerCase().trim();
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const grams = (s: string): Map<string, number> => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) ?? 0) + 1);
    return m;
  };
  const gx = grams(x); const gy = grams(y);
  let hits = 0;
  for (const [g, n] of gx) hits += Math.min(n, gy.get(g) ?? 0);
  return (2 * hits) / (x.length + y.length - 2);
}

interface Cache {
  people: Person[];
  personById: Map<string, string>;
  codeById: Map<string, string>;
  idByCode: Map<string, ObjectId>;
  sites: Site[];
  siteById: Map<string, string>;
  orphanDomains: ObjectId[];
  orphanQa: ObjectId[];
}

export class Refs {
  private cache: Promise<Cache> | undefined;
  private loadedAt = 0;
  private readonly distinct = new Map<string, Promise<string[]>>();
  private readonly applies = new Map<string, Promise<boolean | undefined>>();

  constructor(readonly db: Db) {}

  clear(): void { this.cache = undefined; this.distinct.clear(); this.applies.clear(); this.shares.clear(); }

  /**
   * Can a row the metric counts have this stored field set? Read from the database, cached with the rest.
   *  true       some row the metric counts has it;
   *  false      a filter on it can only give 0 ("sales outcome" of domains still in progress), on evidence: none of
   *             its rows has it, though at least EXPECTED would be if it were set as often as on all rows;
   *  undefined  not known: too few rows to say, a computed or joined field, or rows built by a pipeline.
   */
  fieldApplies(metric: Metric, path: string): Promise<boolean | undefined> {
    if (this.cache && Date.now() - this.loadedAt > MAX_AGE_MS) this.clear();
    if (!STORED.has(metric.collection) || metric.needsTask || path.startsWith('_')) return Promise.resolve(undefined);
    const key = `${metric.id}|${path}`;
    let p = this.applies.get(key);
    if (!p) {
      p = (async (): Promise<boolean | undefined> => {
        const live = await this.liveClause(metric.collection);
        const set = { $match: { [path]: { $exists: true, $nin: [null, '', []] } } };
        const count = async (stages: Document[], limit?: number): Promise<number> => ((await this.db.collection(metric.collection).aggregate([
          ...(live ? [{ $match: live }] : []),
          ...stages,
          ...(limit ? [{ $limit: limit }] : []),
          { $count: 'n' },
        ]).toArray())[0]?.['n'] as number | undefined) ?? 0;
        if (await count([...metric.stages, set], 1)) return true;
        // None of the metric's rows has it. That is evidence only when, were the field set on its rows as often as on
        // all rows, some would be expected: at least EXPECTED of them (none seen by chance: about 5%).
        const share = await this.fieldShare(metric.collection, path);
        const rows = await count(metric.stages);
        return rows * share >= EXPECTED ? false : undefined;
      })().catch(() => undefined);
      this.applies.set(key, p);
    }
    return p;
  }

  private readonly shares = new Map<string, Promise<number>>();
  /** Share of the collection's live rows with this stored field set (0..1). */
  private fieldShare(collection: string, path: string): Promise<number> {
    const key = `${collection}|${path}`;
    let p = this.shares.get(key);
    if (!p) {
      p = (async (): Promise<number> => {
        const live = await this.liveClause(collection);
        const [row] = await this.db.collection(collection).aggregate([
          ...(live ? [{ $match: live }] : []),
          { $group: { _id: null, all: { $sum: 1 }, set: { $sum: { $cond: [{ $and: [{ $ne: [{ $ifNull: [`$${path}`, null] }, null] }, { $ne: [`$${path}`, ''] }, { $ne: [`$${path}`, []] }] }, 1, 0] } } } },
        ]).toArray();
        const all = Number(row?.['all'] ?? 0);
        return all ? Number(row?.['set'] ?? 0) / all : 0;
      })();
      p.catch(() => this.shares.delete(key));
      this.shares.set(key, p);
    }
    return p;
  }

  private load(): Promise<Cache> {
    if (this.cache && Date.now() - this.loadedAt > MAX_AGE_MS) this.clear();
    if (this.cache) return this.cache;
    this.loadedAt = Date.now();
    const db = this.db;
    this.cache = (async (): Promise<Cache> => {
      const [users, tasks, domains] = await Promise.all([
        db.collection('users').find({}, { projection: { name: 1 } }).toArray(),
        db.collection('tasks').find({}, { projection: { projectCode: 1 } }).toArray(),
        db.collection('domains').find({}, { projection: { name: 1, taskId: 1 } }).toArray(),
      ]);
      const people = users.flatMap((u) => (typeof u['name'] === 'string' ? [{ id: u['_id'] as ObjectId, name: u['name'].trim() }] : []));
      const taskIds = new Set(tasks.map((t) => String(t['_id'])));
      // The app deletes tasks without deleting their domains; its screens never show those domains (nor their QA
      // records), so every count here leaves them out too.
      const orphanDomains = domains.filter((d) => !taskIds.has(String(d['taskId']))).map((d) => d['_id'] as ObjectId);
      const liveDomainIds = domains.filter((d) => taskIds.has(String(d['taskId']))).map((d) => d['_id'] as ObjectId);
      const orphanQa = (await db.collection('qadatas').find({ domainId: { $nin: liveDomainIds } }, { projection: { _id: 1 } }).toArray()).map((q) => q['_id'] as ObjectId);
      const sites = domains.flatMap((d) => (typeof d['name'] === 'string' && siteKey(d['name']) && taskIds.has(String(d['taskId'])) ? [{ name: d['name'], key: siteKey(d['name']), taskId: d['taskId'] as ObjectId }] : []));
      return {
        people,
        personById: new Map(people.map((p) => [p.id.toHexString(), p.name])),
        codeById: new Map(tasks.map((t) => [String(t['_id']), String(t['projectCode'] ?? 'NO-CODE')])),
        idByCode: new Map(tasks.map((t) => [String(t['projectCode'] ?? '').toUpperCase(), t['_id'] as ObjectId])),
        sites,
        siteById: new Map(domains.map((d) => [String(d['_id']), String(d['name'] ?? '').trim()])),
        orphanDomains,
        orphanQa,
      };
    })();
    this.cache.catch(() => { this.cache = undefined; });
    return this.cache;
  }

  /** Condition that leaves out records of deleted tasks (undefined when there are none). */
  async liveClause(collection: string): Promise<Document | undefined> {
    if (collection !== 'domains' && collection !== 'qadatas') return undefined;
    const c = await this.load();
    const ids = collection === 'domains' ? c.orphanDomains : c.orphanQa;
    return ids.length ? { _id: { $nin: ids } } : undefined;
  }

  async excludedCount(): Promise<number> { return (await this.load()).orphanDomains.length; }

  async people(): Promise<Person[]> { return (await this.load()).people; }

  /** People matching a typed name: exact, then every word as a whole word, then every word as a substring. */
  async findPeople(name: string): Promise<Person[]> {
    const all = await this.people();
    const q = loose(name);
    if (!q) return [];
    const exact = all.filter((p) => loose(p.name) === q);
    if (exact.length) return exact;
    const parts = name.toLowerCase().split(/\s+/).filter(Boolean);
    const words = (p: Person): string[] => p.name.toLowerCase().split(/\s+/);
    const byWord = all.filter((p) => parts.every((w) => words(p).includes(w)));
    if (byWord.length) return byWord;
    return all.filter((p) => parts.every((w) => p.name.toLowerCase().includes(w)));
  }

  async onePerson(name: string): Promise<Person> {
    const hits = await this.findPeople(name);
    if (hits.length === 1) return hits[0] as Person;
    if (!hits.length) {
      const all = await this.people();
      const close = all.map((p) => ({ p, s: similarity(name, p.name) })).filter((x) => x.s >= 0.5).sort((a, b) => b.s - a.s).slice(0, 5).map((x) => x.p.name);
      throw new UnknownValueError(`I couldn't find a person called "${name}".${close.length ? ` Did you mean ${close.join(', ')}?` : ''}`, close);
    }
    throw new ClarifyError(`More than one person matches "${name}". Which one do you mean?`, hits.slice(0, 8).map((h) => h.name));
  }

  /** Task _id for a project code ("rd 655", "RD-655"). */
  async taskId(code: string): Promise<{ id: ObjectId; code: string }> {
    const c = code.trim().toUpperCase().replace(/^([A-Z]+)\s*-?\s*(\d+)$/, '$1-$2');
    const id = (await this.load()).idByCode.get(c);
    if (!id) throw new UnknownValueError(`I couldn't find a task with project code "${code}".`);
    return { id, code: c };
  }

  /** Project codes in a text that really exist. */
  async codesIn(text: string): Promise<string[]> {
    const c = await this.load();
    const found = [...text.matchAll(/\b([A-Za-z]{2,6})\s?-\s?(\d{1,5})\b/g)].map((m) => `${(m[1] as string).toUpperCase()}-${m[2] as string}`);
    return [...new Set(found.filter((f) => c.idByCode.has(f)))];
  }

  /**
   * Stored websites for what the user wrote: the longest stored site the text starts with (tolerates text glued to
   * a URL, "…/sa/en/--give"), else every site under a bare host ("bershka.com").
   */
  async findSites(text: string): Promise<Site[]> {
    const key = siteKey(text);
    if (!key.includes('.')) return [];
    const { sites } = await this.load();
    const prefixOf = sites.filter((s) => key === s.key || [`${s.key}/`, `${s.key}-`, `${s.key}?`, `${s.key}&`].some((p) => key.startsWith(p)));
    const longest = Math.max(0, ...prefixOf.map((s) => s.key.length));
    return longest ? prefixOf.filter((s) => s.key.length === longest) : sites.filter((s) => s.key.startsWith(key));
  }

  /** Website addresses written in a text. */
  urlsIn(text: string): string[] {
    return [...new Set([...text.matchAll(/\b(?:https?:\/\/|www\.)\S+/gi)].map((m) => m[0]))];
  }

  /** Stored distinct string values of a field (cached). */
  values(collection: string, path: string): Promise<string[]> {
    const key = `${collection}.${path}`;
    let v = this.distinct.get(key);
    if (!v) {
      v = this.db.collection(collection).distinct(path).then((raw) => raw.filter((x): x is string => typeof x === 'string' && x.trim() !== ''));
      this.distinct.set(key, v);
      v.catch(() => this.distinct.delete(key));
    }
    return v;
  }

  /**
   * The stored value meant by what the user wrote: exact, case-insensitive, ignoring punctuation, then the closest
   * by spelling when it is clearly the best. Otherwise UnknownValueError with the closest values.
   */
  async resolveValue(label: string, raw: string, known: readonly string[]): Promise<string> {
    const want = raw.trim();
    if (known.includes(want)) return want;
    const ci = known.find((k) => k.trim().toLowerCase() === want.toLowerCase());
    if (ci) return ci;
    const lo = known.filter((k) => loose(k) === loose(want) && loose(want).length >= 2);
    if (lo.length === 1) return lo[0] as string;
    const scored = known.map((k) => ({ k, s: similarity(want, k) })).sort((a, b) => b.s - a.s);
    const [best, second] = scored;
    if (best && best.s >= 0.72 && (!second || best.s - second.s >= 0.08)) return best.k;
    const close = scored.filter((x) => x.s >= 0.4).slice(0, 4).map((x) => x.k);
    throw new UnknownValueError(`"${raw}" is not a known ${label.toLowerCase()}.${close.length ? ` Did you mean ${close.join(', ')}?` : ''}`, close);
  }

  /** Readable label for an id in a result: a person's name, a task's project code, a website, else the hex id. */
  async label(id: unknown): Promise<string> {
    if (id === null || id === undefined) return '(none)';
    const k = typeof id === 'object' && 'toHexString' in id ? (id as ObjectId).toHexString() : String(id);
    const c = await this.load();
    return c.personById.get(k) ?? c.codeById.get(k) ?? c.siteById.get(k) ?? k;
  }
}

// ============ Project codes and websites written in the question =================================
/**
 * Identifiers written in the question that exist in the database: project codes and website addresses. They are not
 * about what the user means, only which record they name, so a details question can still find its record when the
 * reading left it out.
 */
export interface Hints { codes: string[]; sites: string[] }

export async function findHints(question: string, refs: Refs): Promise<Hints> {
  return { codes: await refs.codesIn(question), sites: refs.urlsIn(question) };
}
