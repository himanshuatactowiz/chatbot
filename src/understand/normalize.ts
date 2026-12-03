/**
 * Deterministic clean-up of the form the model filled, before it is checked. A small model reliably picks the
 * metric but often adds things nobody asked for (a period, a grouping, filters like "all") or copies dates badly.
 * Each rule reads only the question, the hints and the catalog, so it is unit-tested with the model's real mistakes
 * (tests/normalize.test.ts). A value that was already in the previous form is kept, so follow-ups ("and for
 * Ajay?") keep their period, grouping and filters.
 */
import { dimsOf, getMetric } from '../metrics/catalog.js';
import { DATE_FIELDS, DIMENSIONS } from '../metrics/dimensions.js';
import type { Form } from './form.js';
import type { Hints } from './hints.js';
import { resolvePeriod } from './periods.js';

type Filter = Form['filters'][number];

const loose = (s: string): string => s.toLowerCase().replace(/[^a-z0-9&]/g, '');
const wordsOf = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9&-]+/).filter(Boolean);

/** The question asks for a number or a list, not about one named thing. */
const COUNT_CUE = /\b(how many|how much|count|number of|total|per|wise|list|all|top|most|least)\b/i;
/** The question asks to break the number down. */
const GROUP_CUE = /\b(per|each|wise|by|breakdown|break down|split|distribution|most|least|top|highest|lowest|rank\w*)\b/i;
const MOST_CUE = /\b(the most|the least|highest|lowest)\b/i;
/** Words that mean the question is about a time range. */
const PERIOD_CUE = /\b(today|yesterday|tomorrow|weeks?|months?|years?|days?|since|between|before|after|ago|quarter|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|20\d\d)\b/i;

const RELATIVE: [RegExp, (m: RegExpExecArray) => string][] = [
  [/\btoday\b/i, () => 'today'],
  [/\byesterday\b/i, () => 'yesterday'],
  [/\b(this|current) week\b/i, () => 'this_week'],
  [/\b(last|previous|past) week\b/i, () => 'last_week'],
  [/\bnext week\b/i, () => 'next_week'],
  [/\b(this|current) month\b/i, () => 'this_month'],
  [/\b(last|previous) month\b/i, () => 'last_month'],
  [/\bnext month\b/i, () => 'next_month'],
  [/\b(this|current) year\b/i, () => 'this_year'],
  [/\b(last|previous) year\b/i, () => 'last_year'],
  [/\b(?:last|past) (\d{1,3}) (day|week|month)s?\b/i, (m) => `last_${m[1] as string}_${(m[2] as string).toLowerCase()}s`],
  [/\bnext (\d{1,3}) days?\b/i, (m) => `next_${m[1] as string}_days`],
  [/\bin (20\d\d)\b/i, (m) => m[1] as string],
];

/** Which date the question names: the first word that names one. */
const DATE_CUES: [string, RegExp][] = [
  ['target', /\b(target|due|deadline)\b/i],
  ['completed', /\b(complet\w*|deliver\w*|finish\w*|submit\w*)\b/i],
  ['assigned', /\bassign\w*\b/i],
  ['created', /\b(creat\w*|new|joined|added)\b/i],
  ['raised', /\braised\b/i],
];
const ROLE_CUES: [string, RegExp][] = [
  ['TL', /\b(team leads?|tls?)\b/i], ['ATL', /\batls?\b/i], ['QA', /\bqa (people|persons?|members?|team)\b/i],
  ['Manager', /\bmanagers?\b/i], ['Developer', /\bdevelopers?\b/i],
];
const SALES_CUES: [string, RegExp][] = [
  ['Lost', /\b(lost|lose)\b/i], ['In discussion', /\bin discussion\b/i], ['Client rejected solution', /\bclient rejected\b/i],
  ['Solution cost high', /\bcost (is |was )?high\b/i], ['Project on board', /\bon ?board\b/i],
];
const TASK_TYPE_CUES: [string, RegExp][] = [['POC', /\bpoc\b/i], ['Dashboard', /\bdashboard (tasks?|projects?)\b/i], ['Feasibility Check & Sample', /\bfeasibility check\b/i]];
const STATUS_CARDS = ['pending', 'in_progress', 'delayed', 'under_development', 'review_pending', 'yet_to_assign', 'in_rnd', 'on_hold', 'terminated', 'submitted', 'qa_pass', 'qa_fail', 'qa_doubt', 'qa_running', 'qa_pending', 'qa_reject'];
const FEASIBLE_FAMILY = new Set(['feasible', 'no_sales_outcome', 'project_posted']);
const JUNK = new Set(['', 'all', 'any', 'none', 'null', 'na', 'nil', 'every', 'everything']);

function firstCue(question: string, cues: [string, RegExp][]): string | undefined {
  let best: { id: string; at: number } | undefined;
  for (const [id, re] of cues) {
    const m = re.exec(question);
    if (m && (!best || m.index < best.at)) best = { id, at: m.index };
  }
  return best?.id;
}

/** Status a status-card metric counts ("on_hold" -> "On-Hold"). */
function cardStatus(id: string): string | undefined {
  const s: unknown = getMetric(id)?.stages[0]?.['$match']?.['status'];
  return typeof s === 'string' ? s : undefined;
}

/** The period the question states, from its dates (hints) or relative words. */
function statedPeriod(question: string, dates: string[]): Pick<Form, 'period' | 'from' | 'to'> | undefined {
  const days = dates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  const months = dates.filter((d) => /^\d{4}-\d{2}$/.test(d));
  const [first] = days;
  if (days.length >= 2) return { period: '', from: first as string, to: days[days.length - 1] as string };
  if (first) {
    if (/\b(since|from|after)\b/i.test(question)) return { period: '', from: first, to: '' };
    if (/\b(before|until|till|up to)\b/i.test(question)) return { period: '', from: '', to: first };
    return { period: first, from: '', to: '' };
  }
  if (months.length === 1) return { period: months[0] as string, from: '', to: '' };
  for (const [re, token] of RELATIVE) {
    const m = re.exec(question);
    if (m) return { period: token(m), from: '', to: '' };
  }
  return undefined;
}

export interface Normalized { form: Form; fixes: string[] }

export function normalizeForm(raw: Form, question: string, hints: Hints, previous?: Form): Normalized {
  const f: Form = structuredClone(raw);
  const fixes: string[] = [];
  const q = question;
  const qWords = new Set(wordsOf(q));
  const inPrevious = (x: Filter): boolean => Boolean(previous?.filters.some((p) => p.field === x.field && loose(p.value) === loose(x.value)));
  const same = (k: 'period' | 'from' | 'to' | 'groupBy' | 'dateField'): boolean => Boolean(previous && f[k] && previous[k] === f[k]);

  // 1. A question about one named project or website (no counting words) is a record lookup.
  const named = [...hints.codes, ...hints.sites];
  if (named.length && !COUNT_CUE.test(q) && f.intent !== 'record') {
    fixes.push(`intent ${f.intent} -> record (it names ${named.join(', ').slice(0, 60)})`);
    f.intent = 'record';
  }
  if (f.intent === 'record' && named.length) {
    f.records = [...hints.codes.map((key) => ({ kind: 'task' as const, key })), ...hints.sites.map((key) => ({ kind: 'domain' as const, key }))];
  } else if (f.intent === 'record' && getMetric(f.metric) && f.filters.length) {
    // "who reports to X": the model filled a metric with filters and called it a record.
    fixes.push('intent record -> metric (a metric with filters was filled)');
    f.intent = 'metric';
  }
  if (f.intent !== 'metric') return { form: f, fixes };
  f.records = [];

  // 2. Filters that are not values at all ("all", "developer", "assigned" when it names the date).
  const dateCue = firstCue(q, DATE_CUES);
  f.filters = f.filters.filter((x) => {
    const v = loose(x.value);
    const junk = JUNK.has(v) || v === loose(x.field) || (dateCue !== undefined && v === dateCue && !inPrevious(x));
    if (junk) fixes.push(`dropped filter ${x.field}="${x.value}" (not a value)`);
    return !junk;
  });

  // 3. Metric corrections.
  if (f.metric === 'total' && /\b(tasks?|projects?)\b/i.test(q) && !/\b(domains?|websites?|sites?)\b/i.test(q)) {
    const tasksDims = dimsOf(getMetric('tasks')!);
    if (f.filters.every((x) => tasksDims[x.field]) && (!f.groupBy || tasksDims[f.groupBy])) { fixes.push('metric total -> tasks (the question counts tasks)'); f.metric = 'tasks'; }
  }
  const sale = firstCue(q, SALES_CUES);
  if (sale && !FEASIBLE_FAMILY.has(f.metric)) { fixes.push(`metric ${f.metric} -> feasible (sales outcome "${sale}")`); f.metric = 'feasible'; }
  const statuses = f.filters.filter((x) => x.field === 'status');
  if (f.metric === 'total' && statuses.length === 1) {
    const card = STATUS_CARDS.find((id) => loose(cardStatus(id) ?? '') === loose(statuses[0]?.value ?? ''));
    if (card) { fixes.push(`total + status "${statuses[0]?.value}" -> ${card}`); f.metric = card; f.filters = f.filters.filter((x) => x.field !== 'status'); }
  }
  const metric = getMetric(f.metric);
  if (!metric) return { form: f, fixes };
  const dims = dimsOf(metric);

  // 4. Period and date field: only what the question states.
  const before = JSON.stringify([f.period, f.from, f.to]);
  const stated = statedPeriod(q, hints.dates);
  if (stated) Object.assign(f, stated);
  else if (!PERIOD_CUE.test(q) && !same('period') && !same('from') && !same('to')) Object.assign(f, { period: '', from: '', to: '' });
  else if (f.from || f.to) f.period = '';
  else if (f.period && !resolvePeriod(f.period)) f.period = '';
  if (JSON.stringify([f.period, f.from, f.to]) !== before) fixes.push(`period ${before} -> ${JSON.stringify([f.period, f.from, f.to])}`);
  const hasPeriod = Boolean(f.period || f.from || f.to);
  let dateField = hasPeriod ? (dateCue ?? (same('dateField') ? f.dateField : '')) : '';
  if (dateField && (dateField === metric.defaultDate || !DATE_FIELDS[metric.collection][dateField])) dateField = '';
  if (dateField !== f.dateField) { fixes.push(`dateField "${f.dateField}" -> "${dateField}"`); f.dateField = dateField; }

  // 5. Filters nobody asked for, or on the wrong field.
  const kept: Filter[] = [];
  for (const x of f.filters) {
    const dim = dims[x.field];
    const v = x.value.trim();
    const drop = (why: string): void => { fixes.push(`dropped filter ${x.field}="${v}" (${why})`); };
    if (inPrevious(x)) { kept.push(x); continue; }
    if (!dim) {
      // A field this metric doesn't have is reported by check.ts for the repair call, unless it is a person
      // filter with no person in it ("assigned between …").
      const personField = Object.values(DIMENSIONS).some((d) => d[x.field]?.kind === 'user');
      if (personField && !v.split(/\s+/).some((w) => /^[A-Z]/.test(w) && q.includes(w))) { drop('not a person named in the question'); continue; }
      kept.push(x);
      continue;
    }
    if (x.field === 'status' && metric.id !== 'total') { drop(`${metric.label} already sets the status`); continue; }
    if (x.field === 'qaOutcome' && metric.id === 'qa_rounds') { drop('passed / failed are columns of the QA rounds'); continue; }
    if (dim.values && !dim.values.some((d) => loose(d) === loose(v)) && [metric.id, metric.label, ...metric.aliases].some((a) => loose(a) === loose(v))) { drop('it names the metric'); continue; }
    if (dim.kind === 'user' || dim.kind === 'task') {
      // Only the words the user wrote ("Ajay Chauhan" when they wrote "Ajay" -> "Ajay", so it is asked which Ajay).
      const words = v.split(/\s+/).filter((w) => qWords.has(w.toLowerCase().replace(/[^a-z0-9&-]/g, '')));
      const value = words.join(' ');
      if (!value) { drop(`the question names no such ${dim.kind === 'user' ? 'person' : 'project'}`); continue; }
      if (dim.kind === 'user') {
        const known = hints.people.some((p) => words.every((w) => p.toLowerCase().split(/\s+/).includes(w.toLowerCase())));
        const capitalised = words.every((w) => /^[A-Z]/.test(w) && q.includes(w));
        if (!known && !capitalised) { drop('not a person named in the question'); continue; }
      }
      if (value !== v) fixes.push(`filter ${x.field} "${v}" -> "${value}" (as written)`);
      let field = x.field;
      if (field === 'developer' && !/\bdevelopers?\b/i.test(q)) {
        if (/\b(tl|team lead)\b/i.test(q) && dims['tl']) field = 'tl';
        else if (/\bmanager\b/i.test(q) && dims['manager']) field = 'manager';
        if (field !== x.field) fixes.push(`filter developer -> ${field} (the question says so)`);
      }
      kept.push({ field, value });
      continue;
    }
    if (x.field === 'taskType' && metric.id === 'kpi_submitted') { fixes.push(`taskType "${v}" -> kpiCategory`); kept.unshift({ field: 'kpiCategory', value: v }); continue; }
    if (x.field === 'taskType' && loose(v) === 'r&d' && !/\btype\b/i.test(q) && dims['department']) { fixes.push('taskType R&D -> department R&D ("R&D tasks" means the department)'); kept.push({ field: 'department', value: 'R&D' }); continue; }
    kept.push(x);
  }
  const seen = new Set<string>();
  f.filters = kept.filter((x) => {
    // One KPI category; no repeated field=value.
    const k = x.field === 'kpiCategory' ? 'kpiCategory' : `${x.field}=${loose(x.value)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  // 6. Filters the question states that the model left out.
  const add = (field: string, value: string): void => {
    if (dims[field] && !f.filters.some((x) => x.field === field)) { f.filters.push({ field, value }); fixes.push(`added filter ${field}="${value}" (the question says it)`); }
  };
  if (sale) add('salesOutcome', sale);
  if (metric.id === 'people') { const role = firstCue(q, ROLE_CUES); if (role) add('role', role); }
  if (metric.collection === 'tasks') { const t = firstCue(q, TASK_TYPE_CUES); if (t) add('taskType', t); }

  // 7. Grouping only when the question asks for a breakdown.
  if (f.groupBy && !GROUP_CUE.test(q) && !same('groupBy')) { fixes.push(`dropped groupBy ${f.groupBy} (no breakdown asked)`); f.groupBy = ''; }
  const top = /\btop (\d{1,3})\b/i.exec(q);
  if (f.groupBy && top) f.limit = Number(top[1]);
  else if (f.groupBy && !f.limit && MOST_CUE.test(q)) f.limit = 1;
  if (f.groupBy || (/\b(how many|how much|count|number of)\b/i.test(q) && !/\b(list|which|show me)\b/i.test(q))) f.show = 'count';

  return { form: f, fixes };
}
