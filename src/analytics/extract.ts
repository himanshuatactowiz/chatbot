/**
 * Grounding: read the values a question mentions straight from the user's words — statuses and other categories,
 * people, project codes and date ranges — using the real values in the database.
 *
 * Why: the small planner model paraphrases ("under development" -> "in progress"), invents values, drops filters
 * and does date arithmetic badly. With the mentions extracted deterministically we can
 *   1. answer simple questions ("how many web domains in India are on hold") without the model at all, and
 *   2. check every model tool call against what the user actually said, fixing values that drifted.
 */
import { CATALOG, type EntityDef, type EntityName } from './catalog.js';
import { CONCEPTS, OVERDUE_PHRASES, TASK_COMPLETION_PHRASES } from './concepts.js';
import type { Filter, QueryEngine } from './engine.js';
import { GLOSSARY } from './glossary.js';

export interface Mention {
  entity: EntityName;
  /** Catalog field name on `entity`. */
  field: string;
  /** The user's own words for the value (passed to the engine unchanged, so concepts like "under development" work). */
  text: string;
  start: number;
  end: number;
}
export interface PersonMention { text: string; names: string[]; start: number; end: number }
export interface DateMention {
  /** Inclusive start, exclusive end (YYYY-MM-DD). */
  from: string;
  toExclusive: string;
  text: string;
  /** Which date the user meant, from words like "completed", "assigned", "due". */
  kind?: 'created' | 'assigned' | 'completed' | 'target';
}
export type Intent = 'count' | 'list' | 'group';

export interface Extracted {
  question: string;
  /** Entity named explicitly ("domains", "tasks", "people"); undefined when none or several. */
  entity?: EntityName;
  intent?: Intent;
  mentions: Mention[];
  people: PersonMention[];
  codes: string[];
  date?: DateMention;
  /** Words that aren't filler and weren't understood: if any, the question has conditions we can't ground. */
  leftover: string[];
  /** Words about past-the-deadline (handled by the overdue tool, never as a status). */
  overdue: boolean;
  /** "completed tasks": a task's completion is its completeDate. */
  taskCompletion: boolean;
}

// ---------- vocabulary ----------

/** Fields whose values are matched in the text, in priority order (first wins when a phrase fits several). */
const VOCAB_FIELDS: [EntityName, string][] = [
  ['domains', 'status'], ['tasks', 'department'], ['tasks', 'taskType'], ['tasks', 'industryType'],
  ['domains', 'Region'], ['domains', 'typeOfPlatform'], ['tasks', 'typeOfDelivery'],
  ['users', 'role'], ['users', 'department'], ['qa', 'qaOutcome'], ['domains', 'complexity'],
];

/** Synonyms too generic to read as a filter on their own. */
const GENERIC = new Set(['ok', 'query', 'doubt', 'held', 'hold', 'working', 'closed', 'done', 'complete', 'average', 'bi', 'files', 'delivery',
  'research', 'lead', 'leads', 'head', 'media', 'social', 'application', 'engineer', 'reporting', 'simple', 'easy', 'hard', 'dataset', 'pilot',
  'food', 'travel', 'retail', 'property', 'both', 'sample', 'networking', 'streaming', 'beverage', 'other', 'others', 'none', 'all', 'na', 'n/a',
  'status delayed']);

const ENTITY_WORDS: [EntityName, RegExp][] = [
  ['domains', /\b(domains?|websites?|sites?|urls?)\b/i],
  ['tasks', /\b(tasks?|projects?)\b/i],
  ['users', /\b(people|persons?|users?|employees?|staff|members?|team members?|colleagues?)\b/i],
  ['qa', /\bqa (records?|reviews?|cycles?|results?|checks?|submissions?)\b/i],
];

/** Words that add no condition. Anything else left over means the question has a condition we didn't understand. */
export const FILLER = new Set((
  'a an the of in on at to for from with and or is are was were be been being there here this that these those which what whats who whom whose ' +
  'how many much count counts number numbers total totals list lists show give me all every each any some get find display tell please can could would ' +
  'you i we us our my do does did have has had their them they it its currently right now still presently overall so far yet ' +
  'status statuses state stage type types kind kinds category categories region regions country countries platform platforms department departments ' +
  'role roles complexity industry outcome delivery value values ' +
  'domain domains website websites site sites url urls task tasks project projects record records entry entries item items ' +
  'people persons person user users employee employees staff member members colleagues names name details detail info information ' +
  'whose where currently are which also only just exactly about both'
).split(/\s+/));
/** Date cue words count as filler when a date range was found (they only pick which date field). */
const DATE_CUES = new Set('created creation added new received raised came opened started assigned completed finished delivered closed submitted done due target deadline'.split(' '));

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Matches the phrase as whole words, letting spaces/hyphens vary and a trailing plural "s". */
const phraseRe = (p: string): RegExp =>
  new RegExp(`(?<![a-z0-9&])${p.trim().split(/[\s-]+/).map(reEscape).join('[\\s-]+')}s?(?![a-z0-9&])`, 'gi');

interface Phrase { text: string; re: RegExp; targets: [EntityName, string][] }

export class Extractor {
  private phrases: Phrase[] | undefined;
  private peopleIndex: { name: string; tokens: string[] }[] | undefined;

  constructor(private readonly engine: QueryEngine) {}

  clear(): void { this.phrases = undefined; this.peopleIndex = undefined; }

  /** Builds the phrase list from real distinct values + glossary + concepts (cached; cleared on reindex). */
  private async vocab(): Promise<Phrase[]> {
    if (this.phrases) return this.phrases;
    const byText = new Map<string, Phrase>();
    const add = (text: string, target: [EntityName, string]): void => {
      const t = text.trim().toLowerCase();
      if (t.length < 2 || GENERIC.has(t) || FILLER.has(t)) return;
      if (OVERDUE_PHRASES.includes(t)) return;
      const p = byText.get(t) ?? { text: t, re: phraseRe(t), targets: [] };
      if (!p.targets.some(([e, f]) => e === target[0] && f === target[1])) p.targets.push(target);
      byText.set(t, p);
    };
    for (const [entity, field] of VOCAB_FIELDS) {
      const def = (CATALOG[entity] as EntityDef).fields[field];
      if (!def) continue;
      const known = await this.engine.enumValues(entity, def);
      const gloss = GLOSSARY[def.path] ?? {};
      for (const v of known) {
        add(v, [entity, field]);
        for (const s of gloss[v] ?? []) add(s, [entity, field]);
      }
      for (const c of CONCEPTS[def.path] ?? []) if (c.values.some((v) => known.includes(v))) for (const p of c.phrases) add(p, [entity, field]);
    }
    this.phrases = [...byText.values()].sort((a, b) => b.text.length - a.text.length);
    return this.phrases;
  }

  private async people(): Promise<{ name: string; tokens: string[] }[]> {
    if (!this.peopleIndex) this.peopleIndex = (await this.engine.users()).map((u) => ({ name: u.name, tokens: u.name.toLowerCase().split(/\s+/).filter(Boolean) }));
    return this.peopleIndex;
  }

  async extract(question: string, today = new Date()): Promise<Extracted> {
    const q = question.replace(/[’‘]/g, "'").replace(/[“”]/g, '"');
    const taken: [number, number][] = [];
    const free = (s: number, e: number): boolean => taken.every(([a, b]) => e <= a || s >= b);
    const take = (s: number, e: number): void => { taken.push([s, e]); };

    // entity word(s); "QA records" names the qa entity, so its words aren't read as the QA role
    const named = ENTITY_WORDS.filter(([, re]) => re.test(q)).map(([e]) => e);
    const entity = named.length === 1 ? named[0] : undefined;
    for (const [, re] of ENTITY_WORDS) { const m = new RegExp(re.source, 'gi'); for (const x of q.matchAll(m)) take(x.index, x.index + x[0].length); }

    // overdue / completion words
    const overdue = OVERDUE_PHRASES.some((p) => phraseRe(p).test(q));
    const taskCompletion = entity === 'tasks' && TASK_COMPLETION_PHRASES.some((p) => phraseRe(p).test(q)) && !/\b(not|un\w*|in ?complete|yet|pending|open)\b/i.test(q);
    if (taskCompletion) for (const p of TASK_COMPLETION_PHRASES) for (const m of q.matchAll(phraseRe(p))) take(m.index, m.index + m[0].length);

    // project codes
    const codes: string[] = [];
    for (const m of q.matchAll(/\b(RD|OPS)[\s-]?(\d{1,5})\b/gi)) { codes.push(`${(m[1] as string).toUpperCase()}-${m[2] as string}`); take(m.index, m.index + m[0].length); }

    // dates
    const date = parseDate(q, today);
    if (date) for (const m of q.matchAll(new RegExp(reEscape(date.text), 'gi'))) take(m.index, m.index + m[0].length);
    // "domains completed last month": "completed" picks the date field, it is not also a status filter
    // (a status filter would drop domains completed then but re-opened or terminated since).
    if (date?.kind === 'completed') for (const p of TASK_COMPLETION_PHRASES) for (const m of q.matchAll(phraseRe(p))) if (free(m.index, m.index + m[0].length)) take(m.index, m.index + m[0].length);

    // category values (longest phrase first, no overlaps)
    const mentions: Mention[] = [];
    for (const p of await this.vocab()) {
      for (const m of q.matchAll(p.re)) {
        const s = m.index; const e = s + m[0].length;
        if (!free(s, e)) continue;
        // "in the dashboard I see 219": the app's screen, not the task type "Dashboard".
        if (isAppReference(q, p.text, s, e)) { take(s, e); continue; }
        const target = pickTarget(p.targets, entity);
        if (!target) continue;
        // "completed tasks" is about completeDate, not a domain status.
        if (entity === 'tasks' && target[1] === 'status' && TASK_COMPLETION_PHRASES.includes(p.text)) continue;
        take(s, e);
        mentions.push({ entity: target[0], field: target[1], text: m[0], start: s, end: e });
      }
    }

    // people: full names first, then single first/last-name words that belong to a user
    const people: PersonMention[] = [];
    const users = await this.people();
    const words = [...q.matchAll(/[A-Za-z][A-Za-z.'-]*/g)];
    for (let i = 0; i < words.length; i++) {
      const w = words[i] as RegExpMatchArray;
      const s = w.index as number;
      const lw = w[0].toLowerCase();
      if (!free(s, s + w[0].length) || lw.length < 3 || FILLER.has(lw) || DATE_CUES.has(lw)) continue;
      const next = words[i + 1];
      const pair = next ? `${lw} ${next[0].toLowerCase()}` : undefined;
      const full = pair ? users.filter((u) => u.tokens.join(' ').includes(pair) ) : [];
      if (full.length && next) {
        const e = (next.index as number) + next[0].length;
        people.push({ text: q.slice(s, e), names: full.map((u) => u.name), start: s, end: e }); take(s, e); i++;
        continue;
      }
      const single = users.filter((u) => u.tokens.includes(lw));
      if (single.length && (/^[A-Z]/.test(w[0]) || /\b(for|of|by|to|under|with|assigned)\s*$/i.test(q.slice(0, s)))) {
        people.push({ text: w[0], names: single.map((u) => u.name), start: s, end: s + w[0].length }); take(s, s + w[0].length);
      }
    }

    // intent
    let intent: Intent | undefined;
    if (/\b(how many|count|number of|total)\b/i.test(q)) intent = 'count';
    if (/\b(per|by (status|month|year|day|region|country|platform|department|role|type|developer|industry))\b|\bbreak ?down\b|\bdistribution\b|\bgroup(ed)? by\b/i.test(q)) intent = 'group';
    else if (!intent && /\b(list|show|give|which|what|display|find|get|names?|all)\b/i.test(q)) intent = 'list';

    // leftover words
    let rest = '';
    let last = 0;
    for (const [a, b] of [...taken].sort((x, y) => x[0] - y[0])) { rest += q.slice(last, a) + ' '; last = Math.max(last, b); }
    rest += q.slice(last);
    const leftover = rest.toLowerCase().split(/[^a-z0-9&]+/).filter((w) => w && !FILLER.has(w) && !(date && DATE_CUES.has(w)) && !/^\d+$/.test(w));

    return { question: q, ...(entity ? { entity } : {}), ...(intent ? { intent } : {}), mentions, people, codes, ...(date ? { date } : {}), leftover, overdue, taskCompletion };
  }
}

/**
 * Words for the application itself (its screens and reports) that are also stored values: "Dashboard" is a task type,
 * "app" a platform. Used about the app ("in the dashboard I see 219", "the app shows…") they are not a condition on
 * the data; used about records ("dashboard tasks", "the app domains") they still are.
 */
const APP_WORDS = new Set(['dashboard', 'app', 'application', 'portal', 'report', 'screen', 'page', 'panel', 'sheet', 'tool', 'system', 'ui', 'software', 'website']);
const DETERMINER_BEFORE = /\b(the|my|our|your|this|that)\s+$/i;
const PREP_BEFORE = /\b(in|on|from|at|into|via|through|inside|using|with|per|according to)\s+(the|my|our|your|this|that)\s+$/i;
const VERB_AFTER = /^\s*(shows?|showing|says|said|displays?|displaying|has|had|is|was|reports?|lists?|gives?|counts?)\b/i;
const RECORD_AFTER = /^\s*(tasks?|projects?|domains?|websites?|sites?|types?|category|categories|work|jobs?|records?)\b/i;

export function isAppReference(q: string, phrase: string, start: number, end: number): boolean {
  if (!APP_WORDS.has(phrase.toLowerCase().replace(/s$/, ''))) return false;
  const before = q.slice(0, start);
  const after = q.slice(end);
  if (RECORD_AFTER.test(after) || !DETERMINER_BEFORE.test(before)) return false;
  return PREP_BEFORE.test(before) || VERB_AFTER.test(after);
}

/** A phrase that fits several fields: prefer the asked-about entity, then its linked entity, then priority order. */
function pickTarget(targets: [EntityName, string][], entity: EntityName | undefined): [EntityName, string] | undefined {
  if (!targets.length) return undefined;
  if (entity) {
    const own = targets.find(([e]) => e === entity);
    if (own) return own;
    const linked = entity === 'tasks' ? 'domains' : entity === 'domains' ? 'tasks' : undefined;
    const rel = targets.find(([e]) => e === linked);
    if (rel) return rel;
  }
  return targets[0];
}

// ---------- dates ----------

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const ymd = (d: Date): string => d.toISOString().slice(0, 10);
const utc = (y: number, m: number, d: number): Date => new Date(Date.UTC(y, m, d));
const monthIndex = (s: string): number => MONTHS.findIndex((m) => m.startsWith(s.toLowerCase().slice(0, 3)));

/** Turns "last month", "this week", "in May 2026", "2026-05", "since March", "last 7 days"… into an exact range. */
export function parseDate(q: string, today: Date): DateMention | undefined {
  const t = utc(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const Y = t.getUTCFullYear(); const M = t.getUTCMonth();
  const range = (text: string, from: Date, toExclusive: Date): DateMention => {
    const kind = dateKind(q);
    return { from: ymd(from), toExclusive: ymd(toExclusive), text, ...(kind ? { kind } : {}) };
  };
  let m: RegExpExecArray | null;
  if ((m = /\b(between|from)\s+(\d{4}-\d{2}-\d{2})\s+(and|to|till|until)\s+(\d{4}-\d{2}-\d{2})\b/i.exec(q))) {
    const end = new Date(`${m[4] as string}T00:00:00Z`); end.setUTCDate(end.getUTCDate() + 1);
    return range(m[0], new Date(`${m[2] as string}T00:00:00Z`), end);
  }
  if ((m = /\btoday\b/i.exec(q))) return range(m[0], t, utc(Y, M, t.getUTCDate() + 1));
  if ((m = /\byesterday\b/i.exec(q))) return range(m[0], utc(Y, M, t.getUTCDate() - 1), t);
  if ((m = /\b(this|current|last|previous|past)\s+(week|month|year)\b/i.exec(q))) {
    const prev = !/this|current/i.test(m[1] as string);
    const unit = (m[2] as string).toLowerCase();
    if (unit === 'week') {
      const dow = (t.getUTCDay() + 6) % 7; // Monday = 0
      const start = utc(Y, M, t.getUTCDate() - dow - (prev ? 7 : 0));
      return range(m[0], start, utc(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + 7));
    }
    if (unit === 'month') return range(m[0], utc(Y, M - (prev ? 1 : 0), 1), utc(Y, M + (prev ? 0 : 1), 1));
    return range(m[0], utc(Y - (prev ? 1 : 0), 0, 1), utc(Y + (prev ? 0 : 1), 0, 1));
  }
  if ((m = /\b(last|past|previous)\s+(\d{1,3})\s+(days?|weeks?|months?)\b/i.exec(q))) {
    const n = Number(m[2]); const u = (m[3] as string).toLowerCase();
    const from = u.startsWith('day') ? utc(Y, M, t.getUTCDate() - n) : u.startsWith('week') ? utc(Y, M, t.getUTCDate() - 7 * n) : utc(Y, M - n, t.getUTCDate());
    return range(m[0], from, utc(Y, M, t.getUTCDate() + 1));
  }
  if ((m = /\bsince\s+(\d{4}-\d{2}-\d{2})\b/i.exec(q))) return range(m[0], new Date(`${m[1] as string}T00:00:00Z`), utc(Y, M, t.getUTCDate() + 1));
  if ((m = new RegExp(`\\bsince\\s+${MONTH_RE}(?:\\s+(\\d{4}))?\\b`, 'i').exec(q))) {
    const mi = monthIndex(m[1] as string); const y = m[2] ? Number(m[2]) : (mi > M ? Y - 1 : Y);
    return range(m[0], utc(y, mi, 1), utc(Y, M, t.getUTCDate() + 1));
  }
  if ((m = /\b(\d{4}-\d{2}-\d{2})\b/.exec(q))) { const d = new Date(`${m[1] as string}T00:00:00Z`); return range(m[0], d, utc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)); }
  if ((m = /\b(\d{4})-(\d{2})\b/.exec(q))) { const y = Number(m[1]); const mo = Number(m[2]) - 1; return range(m[0], utc(y, mo, 1), utc(y, mo + 1, 1)); }
  if ((m = new RegExp(`\\b(?:in|during|of|for)?\\s*${MONTH_RE}\\s*,?\\s*(\\d{4})\\b`, 'i').exec(q))) {
    const mi = monthIndex(m[1] as string); const y = Number(m[2]);
    return range(m[0].trim(), utc(y, mi, 1), utc(y, mi + 1, 1));
  }
  // A bare month needs "in/during" so "may" the verb isn't read as a date.
  if ((m = new RegExp(`\\b(?:in|during)\\s+${MONTH_RE}\\b`, 'i').exec(q))) {
    const mi = monthIndex(m[1] as string); const y = mi > M ? Y - 1 : Y;
    return range(m[0], utc(y, mi, 1), utc(y, mi + 1, 1));
  }
  if ((m = /\b(?:in|during)\s+(20\d{2})\b/i.exec(q))) { const y = Number(m[1]); return range(m[0], utc(y, 0, 1), utc(y + 1, 0, 1)); }
  return undefined;
}

function dateKind(q: string): DateMention['kind'] {
  if (/\b(complet\w*|finish\w*|deliver\w*|closed|submitted|done)\b/i.test(q)) return 'completed';
  if (/\b(due|target|deadline)\b/i.test(q)) return 'target';
  if (/\bassign\w*\b/i.test(q)) return 'assigned';
  if (/\b(creat\w*|added|new|received|raised|came|opened|started)\b/i.test(q)) return 'created';
  return undefined;
}

/** The date field an entity uses for a kind of date (undefined when it has none). */
export function dateField(entity: EntityName, kind: DateMention['kind']): string | undefined {
  const table: Partial<Record<EntityName, Partial<Record<NonNullable<DateMention['kind']>, string>>>> = {
    tasks: { created: 'createdAt', assigned: 'taskAssignedDate', completed: 'completeDate', target: 'targetDate' },
    domains: { created: 'createdAt', assigned: 'assignDate', completed: 'completeDate', target: 'targetDate' },
    users: { created: 'createdAt' },
    qa: { created: 'submittedAt', assigned: 'submittedAt' },
    annotations: { created: 'assignDate', assigned: 'assignDate', completed: 'completeDate' },
    activity: { created: 'timestamp' },
  };
  return table[entity]?.[kind ?? 'created'];
}

export function dateFilters(entity: EntityName, d: DateMention): Filter[] {
  const field = dateField(entity, d.kind);
  return field ? [{ field, op: 'gte', value: d.from }, { field, op: 'lt', value: d.toExclusive }] : [];
}
