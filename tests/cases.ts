/**
 * Test cases kept as data, all in one file: tests/cases.json. Expectations are plain MongoDB (never the bot's own
 * glossary or macros), evaluated live, so a case stays right as the data changes and a wrong bot definition fails.
 *
 * tests/cases.json: { "about", "sources": { group: "where these cases came from" }, "cases": [ case, ... ] }
 * case: { id, group, split?, q, qaExpected?, botAnswered?, owner?, status, note?, expect?, form?, alsoAccept? }
 *   split "tuned" (default)   cases the prompts, catalog and examples may be tuned on
 *   split "heldout"           frozen (hash per case id in tests/frozen-cases.json): never tuned on, never an example
 *   split "paraphrase"        the 2026-12-01 paraphrase set: written as held-out, then looked at while tuning, so
 *                             reported as its own bucket and not trusted as held-out
 *   status "active"                 counts as PASS / FAIL
 *   status "awaiting-definition"    run and shown separately (the dashboard's definition is not known yet)
 *   status "awaiting-expectation"   imported from a QA sheet, nobody has written `expect` yet: not run
 *
 * expect (one of):
 *   {"count":      {"collection", "filter"? , "pipeline"?}}   the number must appear in the answer
 *   {"countBoth":  {"filter"? , "pipeline"?}}                  domains: the row count AND the distinct-task count must appear
 *                                                              (pipeline: stages before counting, e.g. a $lookup of tasks)
 *   {"values":     {"collection", "filter", "fields": [...]}} every stored value of those fields must appear
 *                                                              (ids shown as names/codes, dates as YYYY-MM-DD, booleans as yes/true)
 *   {"names":      ["..."]}                                    all these strings must appear
 *   {"clarify":    true}  / {"refuse": true}                   must ask or decline, never state a guessed number
 *   {"all":        [expect, ...]}                              every sub-expectation must hold
 * Inside filters / pipelines: {"$taskCode": "RD-655"} -> the task's _id, {"$userName": "A B"} -> the user's _id,
 * {"$now": true} -> now, {"$day": "2026-11-29"} -> that day 00:00 UTC, {"$monthStart": -1} -> first day of last month.
 *
 * alsoAccept (optional): other forms a person accepted for the question (tests/forms.ts: same answer).
 * form (optional): the form the model should fill. tests/forms.ts compares the model's form with it; tests/answers.ts
 * answers it directly (no model) and checks `expect`, which verifies the metric catalog on its own.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ObjectId, type Db, type Document } from 'mongodb';
import type { Refs } from '../src/refs.js';
import type { Form } from '../src/understand/form.js';
import { live } from './live.js';

export type CaseStatus = 'active' | 'awaiting-definition' | 'awaiting-expectation';

export type FileExpect =
  | { count: { collection: string; filter?: Document; pipeline?: Document[] } }
  | { countBoth: { filter?: Document; pipeline?: Document[] } }
  | { values: { collection: string; filter: Document; fields: string[] } }
  | { names: string[] }
  | { clarify: true }
  | { refuse: true }
  | { all: FileExpect[] };

export interface FileCase {
  id: string;
  /** Where the case came from: a key of `sources` (a QA sheet, a chat log, the dashboard cards…). */
  group: string;
  split?: Split;
  q: string;
  status: CaseStatus;
  qaExpected?: string;
  botAnswered?: string;
  owner?: 'bot' | 'qa' | 'definition';
  note?: string;
  expect?: FileExpect;
  /** The form the model should fill for this question (tests/forms.ts); tests/answers.ts answers it without a model. */
  form?: Partial<Form>;
  /**
   * Other forms that also answer the question, decided by a person (tests/forms.ts scores a match as same answer).
   * Only for forms whose result differs from `form` but whose answer shows the asked number (e.g. as one measure).
   */
  alsoAccept?: Partial<Form>[];
}

export type Split = 'tuned' | 'heldout' | 'paraphrase';
export const SPLITS: readonly Split[] = ['tuned', 'heldout', 'paraphrase'];

export interface CasesFile { about?: string; sources: Record<string, string>; cases: FileCase[] }

export interface Verdict { ok: boolean; detail: string }

export const CASES_FILE = resolve(process.cwd(), 'tests', 'cases.json');

/** SHA-256 of a text with line endings normalised (a Windows checkout hashes the same as a Linux one). */
const sha = (text: string): string => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');

/** SHA-256 of the case file. */
export const casesHash = (path = CASES_FILE): string => sha(readFileSync(path, 'utf8'));

/** SHA-256 of one case, for freezing held-out cases. */
export const caseHash = (c: FileCase): string => sha(JSON.stringify(c));

export function readCasesFile(path = CASES_FILE): CasesFile {
  return JSON.parse(readFileSync(path, 'utf8')) as CasesFile;
}

export function loadCases(path = CASES_FILE): (FileCase & { split: Split })[] {
  const { cases } = readCasesFile(path);
  const ids = new Set<string>();
  return cases.map((c) => {
    if (ids.has(c.id)) throw new Error(`tests/cases.json: case id ${c.id} is used twice`);
    ids.add(c.id);
    const split = c.split ?? 'tuned';
    if (!SPLITS.includes(split)) throw new Error(`${c.id}: unknown split "${String(split)}"`);
    return { ...c, split };
  });
}

export const REFUSAL = /couldn't|could not|not sure|did you mean|which one|which do you mean|no records|not valid|cannot|can't|isn't|is not a|not find|clarify|reply with/i;
const numbersIn = (s: string): number[] => [...s.matchAll(/\d[\d,]*(\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, '')));
/** Case, spacing and separators don't matter: "csv,excel" matches "CSV, Excel"; "\thttps://x/" matches "https://x/". */
const norm = (s: string): string => s.toLowerCase().replace(/[\s,;|]+/g, '');

export class CaseEvaluator {
  private userIds: Map<string, string> | undefined;
  private taskCodes: Map<string, string> | undefined;

  constructor(private readonly db: Db, private readonly refs: Refs) {}

  async check(expect: FileExpect, answer: string): Promise<Verdict> {
    if ('all' in expect) {
      const parts = await Promise.all(expect.all.map((e) => this.check(e, answer)));
      return { ok: parts.every((p) => p.ok), detail: parts.map((p) => `${p.ok ? '✓' : '✗'} ${p.detail}`).join('; ') };
    }
    if ('clarify' in expect || 'refuse' in expect) {
      return { ok: REFUSAL.test(answer), detail: 'expected a question / refusal, not a guessed answer' };
    }
    if ('names' in expect) {
      const missing = expect.names.filter((n) => !norm(answer).includes(norm(n)));
      return { ok: missing.length === 0, detail: `expected ${expect.names.join(', ')}${missing.length ? ` (missing ${missing.join(', ')})` : ''}` };
    }
    if ('count' in expect) {
      const want = await this.count(expect.count.collection, expect.count.filter, expect.count.pipeline);
      return { ok: numbersIn(answer).includes(want), detail: `expected ${want}` };
    }
    if ('countBoth' in expect) {
      const live0 = await live(this.refs, 'domains', await this.resolve(expect.countBoth.filter ?? {}) as Document);
      const stages = [{ $match: live0 }, ...(await this.resolve(expect.countBoth.pipeline ?? []) as Document[]),
        { $group: { _id: null, rows: { $sum: 1 }, tasks: { $addToSet: '$taskId' } } }];
      const r = (await this.db.collection('domains').aggregate(stages).toArray())[0];
      const rows = Number(r?.['rows'] ?? 0); const tasks = Array.isArray(r?.['tasks']) ? (r['tasks'] as unknown[]).length : 0;
      const nums = numbersIn(answer);
      return { ok: nums.includes(rows) && nums.includes(tasks), detail: `expected ${rows} domains and ${tasks} tasks` };
    }
    const { collection, filter, fields } = expect.values;
    const docs = await this.db.collection(collection).find(await live(this.refs, collection, await this.resolve(filter) as Document)).limit(50).toArray();
    const wanted = new Set<string>();
    for (const d of docs) for (const f of fields) for (const v of await this.readable(pick(d, f))) wanted.add(v);
    if (!wanted.size) return { ok: false, detail: `test data problem: no stored ${fields.join(', ')} for ${JSON.stringify(filter)}` };
    const ans = norm(answer);
    // A boolean is shown either as yes/no or true/false.
    const present = (v: string): boolean => (v === 'true' ? /\b(yes|true)\b/i.test(answer) : v === 'false' ? /\b(no|false)\b/i.test(answer) : ans.includes(norm(v)));
    const missing = [...wanted].filter((v) => !present(v));
    return { ok: missing.length === 0, detail: `expected ${[...wanted].join(' | ')}${missing.length ? ` (missing ${missing.join(' | ')})` : ''}` };
  }

  private async count(collection: string, filter?: Document, pipeline?: Document[]): Promise<number> {
    if (pipeline) {
      const p = await this.resolve(pipeline) as Document[];
      const clause = await live(this.refs, collection, {});
      const stages = Object.keys(clause).length ? [{ $match: clause }, ...p] : p;
      const rows = await this.db.collection(collection).aggregate(stages).toArray();
      const first = rows[0];
      return first ? Number(Object.values(first).find((v) => typeof v === 'number') ?? 0) : 0;
    }
    return this.db.collection(collection).countDocuments(await live(this.refs, collection, await this.resolve(filter ?? {}) as Document));
  }

  /** Test-side helpers ($taskCode, $userName, $now, $day) -> real values. */
  private async resolve(v: unknown): Promise<unknown> {
    if (Array.isArray(v)) return Promise.all(v.map((x) => this.resolve(x)));
    if (typeof v !== 'object' || v === null) return v;
    const o = v as Document;
    const keys = Object.keys(o);
    if (keys.length === 1) {
      const k = keys[0] as string; const x = o[k];
      if (k === '$taskCode') {
        const t = await this.db.collection('tasks').findOne({ projectCode: String(x) }, { projection: { _id: 1 } });
        if (!t) throw new Error(`test data: no task ${String(x)}`);
        return t['_id'];
      }
      if (k === '$userName') {
        const u = await this.db.collection('users').findOne({ name: String(x) }, { projection: { _id: 1 } });
        if (!u) throw new Error(`test data: no user ${String(x)}`);
        return u['_id'];
      }
      if (k === '$now') return new Date();
      if (k === '$day') return new Date(`${String(x)}T00:00:00Z`);
      if (k === '$monthStart') { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + Number(x), 1)); }
    }
    const out: Document = {};
    for (const [k, x] of Object.entries(o)) out[k] = await this.resolve(x);
    return out;
  }

  /** Stored value -> the strings the answer should show (ids as names / project codes, dates as YYYY-MM-DD). */
  private async readable(v: unknown): Promise<string[]> {
    if (v === null || v === undefined || v === '') return [];
    if (Array.isArray(v)) return (await Promise.all(v.map((x) => this.readable(x)))).flat();
    if (v instanceof Date) return [v.toISOString().slice(0, 10)];
    if (v instanceof ObjectId) {
      const id = v.toHexString();
      if (!this.userIds) {
        const users = await this.db.collection('users').find({}, { projection: { name: 1 } }).toArray();
        this.userIds = new Map(users.map((u) => [String(u['_id']), String(u['name'] ?? '').trim()]));
        const tasks = await this.db.collection('tasks').find({}, { projection: { projectCode: 1 } }).toArray();
        this.taskCodes = new Map(tasks.map((t) => [String(t['_id']), String(t['projectCode'] ?? '')]));
      }
      const label = this.userIds.get(id) ?? this.taskCodes?.get(id);
      return label ? [label] : [];
    }
    if (typeof v === 'boolean') return [String(v)];
    return [String(v).trim()];
  }
}

function pick(doc: Document, path: string): unknown {
  let cur: unknown = doc;
  for (const p of path.split('.')) {
    if (Array.isArray(cur)) cur = cur.map((x) => (x as Document)?.[p]);
    else cur = (cur as Document | undefined)?.[p];
  }
  return cur;
}
