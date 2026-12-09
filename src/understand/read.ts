/**
 * Step 1 of understanding: the model reads the question and says what the user wants, in plain terms: count or list,
 * of what, under which conditions, for whom, when, and whether it follows up on the previous answer. It sees no
 * metric catalog and no field ids, only general facts about the TMS, so it describes the intent instead of guessing
 * ids. Code then finds the metrics and filters that mean the same (match.ts) and the model picks among them
 * (understand.ts).
 */
import { z } from 'zod';
import type { Config } from '../config.js';
import { chatJson, type Message, type OnCall } from '../llm.js';
import { METRICS } from '../metrics/catalog.js';
import { DIMENSIONS, DOMAIN_STATUSES, ROLES } from '../metrics/dimensions.js';
import { examplesBlock, type Similar } from './examples.js';
import { compactForm, type Form } from './form.js';
import { tokens } from './match.js';
import { datesIn, PERIOD_HELP, resolvePeriod } from './periods.js';

export const KINDS = ['data', 'details', 'search', 'other'] as const;
export const ACTIONS = ['count', 'list', 'breakdown'] as const;
export const NAME_KINDS = ['person', 'project', 'website', 'poc', 'annotation'] as const;
export const ORDERS = ['', 'most', 'least', 'latest', 'oldest'] as const;
export const BUCKETS = ['', 'day', 'week', 'month', 'year'] as const;
export const FOLLOW_UPS = ['new', 'change_previous', 'list_previous'] as const;
export const DATE_WHICH = ['', 'created', 'completed', 'target', 'assigned', 'developerAssigned', 'taskAssigned', 'reopened', 'posted'] as const;

const TimeSchema = z.object({
  period: z.string().default(''),
  from: z.string().default(''),
  to: z.string().default(''),
  which: z.string().default(''),
  perEach: z.enum(BUCKETS).catch(''),
});
const RankingSchema = z.object({ order: z.enum(ORDERS).catch(''), top: z.number().int().min(0).max(500).catch(0) });
const MeasureSchema = z.object({ fn: z.enum(['', 'sum', 'avg', 'min', 'max']).catch(''), of: z.string().default('') });
const PerGroupSchema = z.object({ op: z.enum(['', 'gt', 'gte', 'lt', 'lte', 'eq']).catch(''), value: z.number().catch(0) });

export const ReadingSchema = z.object({
  kind: z.enum(KINDS).catch('data'),
  summary: z.string().default(''),
  action: z.enum(ACTIONS).catch('count'),
  things: z.string().default(''),
  conditions: z.array(z.object({ meaning: z.string(), said: z.string().default(''), negated: z.boolean().default(false) })).default([]),
  names: z.array(z.object({ kind: z.enum(NAME_KINDS), text: z.string(), as: z.string().default('') })).default([]),
  time: TimeSchema.default({ period: '', from: '', to: '', which: '', perEach: '' }),
  breakdownBy: z.array(z.string()).default([]),
  ranking: RankingSchema.default({ order: '', top: 0 }),
  measure: MeasureSchema.default({ fn: '', of: '' }),
  perGroup: PerGroupSchema.default({ op: '', value: 0 }),
  followUp: z.enum(FOLLOW_UPS).catch('new'),
});

export type Reading = z.infer<typeof ReadingSchema>;

export const emptyReading = (over: Partial<Reading> = {}): Reading => ReadingSchema.parse({ ...over });

const str = { type: 'string' };
const oneOf = (values: readonly string[]): Record<string, unknown> => ({ type: 'string', enum: [...values] });

export function readingJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      kind: oneOf(KINDS),
      summary: str,
      action: oneOf(ACTIONS),
      things: str,
      conditions: { type: 'array', items: { type: 'object', properties: { meaning: str, said: str, negated: { type: 'boolean' } }, required: ['meaning', 'said'] } },
      names: { type: 'array', items: { type: 'object', properties: { kind: oneOf(NAME_KINDS), text: str, as: str }, required: ['kind', 'text'] } },
      time: { type: 'object', properties: { period: str, from: str, to: str, which: oneOf(DATE_WHICH), perEach: oneOf(BUCKETS) } },
      breakdownBy: { type: 'array', items: str },
      ranking: { type: 'object', properties: { order: oneOf(ORDERS), top: { type: 'integer' } } },
      measure: { type: 'object', properties: { fn: oneOf(['', 'sum', 'avg', 'min', 'max']), of: str } },
      perGroup: { type: 'object', properties: { op: oneOf(['', 'gt', 'gte', 'lt', 'lte', 'eq']), value: { type: 'number' } } },
      followUp: oneOf(FOLLOW_UPS),
    },
    required: ['kind', 'summary', 'action', 'things', 'conditions', 'followUp'],
  };
}

export function readSystemPrompt(today: string): string {
  return `You read a question about the TMS (task management system) and write down what the user wants, as JSON. You do not answer it.

THE TMS
A task (a project, with a code like XY-101) has domains (websites). Developers work on domains, then QA reviews them. A domain has one status at a time: ${DOMAIN_STATUSES.join(', ')}. The team also has escalations, POCs, annotations, QA rounds (each review of a domain by QA, with a result), QA errors and doubts, activity logs and KPI targets. People have a role: ${ROLES.join(', ')}. A role is never a person's name.

FIELDS
- kind: data (a number, list or breakdown, also of the domains of a named task: "list the domains of XY-101") | details (facts about one named task, website, person, POC or annotation: its dates, frequency, the developers or people on it) | search (what project texts say: descriptions, scope, requirements) | other (not about the TMS).
- summary: the question rewritten as one clear sentence, typos fixed, follow-ups made complete (e.g. "count domains whose status is QA Running").
- action: count | list ("list", "which", "show me", "give me the …", "what are those") | breakdown ("per X", "X wise", "by X", "who has the most").
- things: always filled: what is counted or listed, in plain words (domains, tasks, people, QA rounds, escalations…); "websites" and "sites" are domains. "Tasks" asked about a status means the same as domains.
- conditions: every condition the user puts on the things, one per item, as a short clean phrase with typos fixed: a status ("status QA Running"), a state ("currently in QA", "sent to QA", "assigned to a QA person", "R&D work", "delayed now"), a type or value ("feasible", "department R&D", "role Developer", "platform app"), a number ("delay count more than 2"). Not the things themselves, not names, not dates, not the breakdown. Write a status name only when the user's words mean exactly that status; otherwise keep their meaning in plain words. said: the user's own words for this condition, copied from the question as written (typos and all). negated: true when the user excludes it ("not", "except", "without").
- names: real people, project codes, websites, POCs or annotations written in the question, copied as written. as: how a person relates ("developer", "TL", "manager", "QA person", "reports to", "posted by", "assigned by"; empty if not said). Roles alone ("QA", "the TL", "developers") are conditions, not names.
- time: period as one token (${PERIOD_HELP}) for one span of time ("last month", "in October 2026" = 2026-10, "this week"), or from/to as YYYY-MM-DD for "between A and B"; which: the date it applies to only if the question names it (created, completed, target/due, assigned, reopened, posted); perEach only to split the count into one row per day / week / month / year ("month by month", "per week", "daily", "monthly trend"). A single month is a period, never perEach.
- breakdownBy: what to break down by, in plain words ("developer", "TL", "status", "region"). "who" means the person doing the work, usually "developer". Words that only name a field to split the count by go here, never in conditions.
- ranking: order most | least | latest | oldest; top: N for "top N", 1 when the question asks for one ("the developer with the most"), else 0.
- measure: fn sum | avg | min | max and of (the number), for "average delay count" etc.
- perGroup: for thresholds on a breakdown ("developers with more than 5 domains"): op and value.
- followUp: new | change_previous (keeps the previous question and changes part of it: "and for Meera?", "what about last month", "how many are terminated") | list_previous (asks to list or show the previous answer's items: "which are those 3 tasks", "list them", "show me those").
Leave out everything the question does not say.

EXAMPLES
how many tasks are currently in qa -> {"kind":"data","summary":"count domains that are currently in QA","action":"count","things":"domains","conditions":[{"meaning":"currently in QA","said":"currently in qa"}],"followUp":"new"}
list me the tasks which are in qa running -> {"kind":"data","summary":"list tasks whose status is QA Running","action":"list","things":"tasks","conditions":[{"meaning":"status QA Running","said":"in qa running"}],"followUp":"new"}
websites handed over to qa so far -> {"kind":"data","summary":"count domains submitted for QA","action":"count","things":"domains","conditions":[{"meaning":"submitted for QA","said":"handed over to qa"}],"followUp":"new"}
domains currently in delay that are assigned to QA -> {"kind":"data","summary":"count domains currently delayed that have a QA person assigned","action":"count","things":"domains","conditions":[{"meaning":"currently delayed","said":"currently in delay"},{"meaning":"assigned to a QA person","said":"assigned to QA"}],"followUp":"new"}
terminated R&D domains of Meera Kapoor per status -> {"kind":"data","summary":"count terminated R&D-work domains of developer Meera Kapoor per status","action":"breakdown","things":"domains","conditions":[{"meaning":"terminated","said":"terminated"},{"meaning":"R&D work","said":"R&D"}],"names":[{"kind":"person","text":"Meera Kapoor","as":"developer"}],"breakdownBy":["status"],"followUp":"new"}
who has the least KPI submitted domains last month -> {"kind":"data","summary":"developers with the fewest KPI submitted domains last month","action":"breakdown","things":"domains","conditions":[{"meaning":"KPI submitted","said":"KPI submitted"}],"time":{"period":"last_month"},"breakdownBy":["developer"],"ranking":{"order":"least","top":10},"followUp":"new"}
how many developers are there -> {"kind":"data","summary":"count people with role Developer","action":"count","things":"people","conditions":[{"meaning":"role Developer","said":"developers"}],"followUp":"new"}
how many POC tasks are there -> {"kind":"data","summary":"count tasks whose task type is POC","action":"count","things":"tasks","conditions":[{"meaning":"task type POC","said":"POC tasks"}],"followUp":"new"}
new tasks added in the previous month -> {"kind":"data","summary":"count tasks created in the previous month","action":"count","things":"tasks","time":{"period":"last_month","which":"created"},"followUp":"new"}
status wise domains assigned in October 2026 -> {"kind":"data","summary":"count domains assigned in October 2026 per status","action":"breakdown","things":"domains","time":{"period":"2026-10","which":"assigned"},"breakdownBy":["status"],"followUp":"new"}
tasks created month by month -> {"kind":"data","summary":"count tasks created per month","action":"breakdown","things":"tasks","time":{"which":"created","perEach":"month"},"followUp":"new"}
how many websites has Meera Kapoor finished late -> {"kind":"data","summary":"count domains developer Meera Kapoor submitted late","action":"count","things":"domains","conditions":[{"meaning":"submitted late","said":"finished late"}],"names":[{"kind":"person","text":"Meera Kapoor","as":"developer"}],"followUp":"new"}
the developer holding the largest number of websites -> {"kind":"data","summary":"the developer with the most domains","action":"breakdown","things":"domains","breakdownBy":["developer"],"ranking":{"order":"most","top":1},"followUp":"new"}
show the websites under XY-101 -> {"kind":"data","summary":"list the domains of task XY-101","action":"list","things":"domains","names":[{"kind":"project","text":"XY-101"}],"followUp":"new"}
when is XY-204 due -> {"kind":"details","summary":"details of task XY-204","action":"count","names":[{"kind":"project","text":"XY-204"}],"followUp":"new"}
which developers are working on XY-307 -> {"kind":"details","summary":"details of task XY-307 (its developers)","action":"list","names":[{"kind":"project","text":"XY-307"}],"followUp":"new"}
(after a question about QA Running) which are those 3 tasks -> {"kind":"data","summary":"list the tasks of the previous answer","action":"list","followUp":"list_previous"}
(after a question about on-hold domains) and for Meera? -> {"kind":"data","summary":"count on-hold domains of Meera","action":"count","names":[{"kind":"person","text":"Meera"}],"followUp":"change_previous"}

Today is ${today}.`;
}

export interface ReadInput {
  question: string;
  previous?: { question: string; form: Form } | undefined;
  /** Solved questions close to this one (examples.ts), shown before the question. */
  examples?: readonly Similar[] | undefined;
}

export function readUserPrompt(input: ReadInput): string {
  const lines: string[] = [];
  const ex = examplesBlock(input.examples ?? []);
  if (ex.length) lines.push(...ex, 'Write the reading so the same can be found again: one condition per rule or filter those answers needed.', '');
  if (input.previous) lines.push(`Previous question: ${input.previous.question}`, `What it counted: ${JSON.stringify(compactForm(input.previous.form))}`);
  lines.push(`Question: ${input.question}`);
  return lines.join('\n');
}

export async function read(cfg: Config, input: ReadInput, signal?: AbortSignal, onCall?: OnCall): Promise<Reading> {
  const call = cfg.readModel ? { model: cfg.readModel } : {};
  const messages: Message[] = [
    { role: 'system', content: readSystemPrompt(new Date().toISOString().slice(0, 10)) },
    { role: 'user', content: readUserPrompt(input) },
  ];
  // A long question (a pasted URL) makes a long summary: the budget grows with it, so the reply is not cut off.
  const numPredict = cfg.formMaxTokens + Math.ceil(input.question.length / 2);
  const raw = await chatJson(cfg, messages, readingJsonSchema(), signal, onCall, 'read', { ...call, numPredict });
  const parsed = ReadingSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`The model's reading did not match the schema: ${parsed.error.message.slice(0, 300)}`);
  return cleanReading(parsed.data);
}

/** Drops empty items the model wrote. */
export function cleanReading(r: Reading): Reading {
  return {
    ...r,
    conditions: r.conditions.filter((c) => c.meaning.trim()),
    names: r.names.filter((n) => n.text.trim()),
    breakdownBy: r.breakdownBy.filter((b) => b.trim()),
  };
}

/**
 * The catalog's own words: metric labels, field labels and fixed values (not aliases or descriptions). A word of the
 * question that is none of these and is part of a person's name is the name, not a business word.
 */
const CATALOG_WORDS = new Set([
  ...METRICS.flatMap((m) => tokens(m.label)),
  ...Object.values(DIMENSIONS).flatMap((dims) => Object.values(dims).flatMap((d) => [...tokens(d.label), ...(d.values ?? []).flatMap((v) => tokens(v))])),
]);

/** Words of the labels of person fields (Developer, TL, QA person…): a phrase made only of these relates a person. */
const PERSON_FIELD_WORDS = new Set(Object.values(DIMENSIONS).flatMap((dims) => Object.values(dims).filter((d) => d.kind === 'user').flatMap((d) => tokens(d.label))));
const isRelation = (phrase: string): boolean => { const t = tokens(phrase); return t.length > 0 && t.every((w) => PERSON_FIELD_WORDS.has(w)); };

/** Is this what some metric counts (its unit: domains, tasks, people…)? */
const UNIT_WORDS = METRICS.map((m) => tokens(m.unit));
const isUnit = (things: string): boolean => { const t = tokens(things); return t.length > 0 && UNIT_WORDS.some((u) => t.every((w) => u.includes(w))); };

/** Labels of fields one can split by (a yes/no field's label is itself a condition: "Assigned to QA"), as words. */
const FIELD_LABELS = [...new Set(Object.values(DIMENSIONS).flatMap((dims) => Object.values(dims).filter((d) => d.kind !== 'bool').map((d) => d.label)))]
  .map((label) => ({ label, words: tokens(label) }));

export interface TidyInput {
  question: string;
  /** Every person's full name (refs.people()). */
  people: readonly string[];
  /** Project codes written in the question that exist (hints). */
  codes: readonly string[];
}

/**
 * Puts what the reading wrote in the wrong place where it belongs, using only the catalog's own words and the
 * database, never word lists:
 *  - a condition naming a person ("tl Meera Kapoor", "developer" said as "Meera") becomes a name, related as the rest of
 *    the condition says; a person is someone's full name as stored, written anywhere in the condition, or a word of
 *    someone's name that is not a word of the catalog;
 *  - a condition naming a project code that exists becomes a project name;
 *  - in a breakdown question, a condition that only names a field ("status", "per department", "QA person") becomes
 *    the breakdown;
 *  - two exact dates in the question, when the reading has no time, become the range, and a condition that only
 *    held those dates is dropped.
 */
export function tidyReading(r: Reading, input: TidyInput): { reading: Reading; fixes: string[] } {
  const fixes: string[] = [];
  const nameWords = new Set(input.people.flatMap((p) => p.toLowerCase().split(/\s+/)).filter((w) => w.length >= 3 && !CATALOG_WORDS.has(tokens(w)[0] ?? w)));
  const isNameWord = (w: string): boolean => nameWords.has(w.toLowerCase());
  const words = (s: string): string[] => s.split(/[^\p{L}\p{N}&-]+/u).filter(Boolean);
  const names = [...r.names];
  const has = (text: string): boolean => names.some((n) => n.text.toLowerCase() === text.toLowerCase());
  // Full names of two or more words, longest first, as they are stored.
  const fullNames = input.people.map((p) => ({ name: p, w: words(p.toLowerCase()) })).filter((p) => p.w.length >= 2).sort((a, b) => b.w.length - a.w.length);
  const fullNameIn = (text: string): string | undefined => {
    const t = ` ${words(text.toLowerCase()).join(' ')} `;
    return fullNames.find((p) => t.includes(` ${p.w.join(' ')} `))?.name;
  };
  const conditions: Reading['conditions'] = [];
  const breakdownBy = [...r.breakdownBy];
  const action = r.action;
  let time = r.time;

  // A period that is no period token but holds two dates ("2026-11-01..2026-11-15") is the range between them.
  if (time.period && !resolvePeriod(time.period)) {
    const iso = (time.period.match(/\d{4}-\d{2}-\d{2}/g) ?? []).sort();
    if (iso.length === 2 && !time.from && !time.to) {
      time = { ...time, period: '', from: iso[0] as string, to: iso[1] as string };
      fixes.push(`period "${r.time.period}" is the range ${time.from}..${time.to}`);
    }
  }
  // "How many" of something the catalog counts, about a named record, is a count, not that record's details.
  let kind = r.kind;
  if (kind === 'details' && r.action === 'count' && r.names.length && isUnit(r.things)) {
    kind = 'data';
    fixes.push(`a count of ${r.things} of ${r.names.map((n) => n.text).join(', ')}: data, not details`);
  }
  const timeless = !time.period && !time.from && !time.to && !time.perEach;
  const days = datesIn(input.question).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  const range = timeless && days.length === 2 ? { from: days[0] as string, to: days[1] as string } : undefined;
  if (range) { time = { ...time, from: range.from, to: range.to }; fixes.push(`period ${range.from}..${range.to} from the dates in the question`); }

  for (const c of r.conditions) {
    const said = c.said || c.meaning;
    // A project code that exists.
    const code = input.codes.find((x) => `${c.meaning} ${said}`.toLowerCase().includes(x.toLowerCase()));
    if (code) {
      if (!has(code)) names.push({ kind: 'project', text: code, as: '' });
      fixes.push(`condition "${c.meaning}" is the project ${code}`);
      continue;
    }
    // A person's full name from the database, written anywhere in the condition ("TL Meera Kapoor"): the rest of the
    // condition's words say how the person relates ("TL").
    // A name the reading already has, said next to a real rule ("is X working on"), leaves the rule a condition; one
    // whose clean phrase only names a person field ("tl") is that name's relation.
    const inMeaningFull = fullNameIn(c.meaning);
    const full = inMeaningFull ?? fullNameIn(said);
    if (full && (inMeaningFull || !has(full) || isRelation(c.meaning))) {
      const own = new Set(words(full).map((w) => w.toLowerCase()));
      const rest = (s: string): string => words(s).filter((w) => !own.has(w.toLowerCase())).join(' ');
      const as = rest(c.meaning) || rest(said);
      const known = names.findIndex((n) => n.text.toLowerCase() === full.toLowerCase());
      if (known < 0) names.push({ kind: 'person', text: full, as });
      else if (!names[known]?.as && as) names[known] = { ...(names[known] as Reading['names'][number]), as };
      fixes.push(`condition "${c.meaning}" is the person ${full}${as ? ` (${as})` : ''}`);
      continue;
    }
    // A person: the name words of the clean phrase, else of the user's words when those are only the name.
    const inMeaning = words(c.meaning).filter(isNameWord);
    const saidWords = words(said);
    const inSaid = saidWords.filter(isNameWord);
    const onlyName = inSaid.length > 0 && saidWords.every((w) => isNameWord(w) || !CATALOG_WORDS.has(tokens(w)[0] ?? w));
    const person = inMeaning.length ? inMeaning : onlyName ? inSaid : [];
    if (person.length) {
      const text = person.join(' ');
      const as = words(c.meaning).filter((w) => !isNameWord(w)).join(' ');
      if (!has(text)) names.push({ kind: 'person', text, as });
      fixes.push(`condition "${c.meaning}" is the person ${text}${as ? ` (${as})` : ''}`);
      continue;
    }
    // Only the dates of the range.
    if (range && datesIn(said).length) { fixes.push(`condition "${c.meaning}" is the period`); continue; }
    // In a breakdown question, a condition that is only a field's name (and words that are not the catalog's) is
    // what to split by.
    const mine = tokens(c.meaning);
    const field = r.action === 'breakdown' && !c.negated ? FIELD_LABELS.find((f) => f.words.every((w) => mine.includes(w)) && mine.every((w) => f.words.includes(w) || !CATALOG_WORDS.has(w))) : undefined;
    if (field) {
      breakdownBy.push(c.meaning);
      fixes.push(`condition "${c.meaning}" names the field ${field.label}: a breakdown`);
      continue;
    }
    conditions.push(c);
  }
  // A project code the reading left out of a data question.
  if (r.kind === 'data') for (const code of input.codes) if (!has(code)) { names.push({ kind: 'project', text: code, as: '' }); fixes.push(`added the project ${code} named in the question`); }
  return { reading: { ...r, kind, conditions, names, breakdownBy, action, time }, fixes };
}
