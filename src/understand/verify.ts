/**
 * Step 4 of understanding, in code: turn the model's choice into the form, and check it by structure, not by words.
 *
 *  - Every item of the reading (a condition or a name) has one decision from its own candidates (the pick schema makes
 *    that so): a metric, a filter, the date a period is on, or "none". An item decided "none" is asked about.
 *  - Items that chose different metrics, or a filter the chosen metric does not have, are problems the model gets once
 *    to fix; a person's field the metric lacks falls back to the item's next person field the metric has.
 *  - list or count, grouping, ranking, the measure and the period come from the reading, not from the model's choice.
 *  - A follow-up that changes the previous question starts from the previous form; one that lists it reuses it.
 *  - When no item is a metric, the metric is the base metric of what the question counts (All domains, Tasks…) if the
 *    model chose another metric of the same rows that adds a rule nobody stated: when every condition became a filter
 *    or the period's date (and the metric is no condition's candidate), or when the question has no condition and that
 *    metric is no closer to the question.
 *  - A base metric has no rule, so it cannot stand for a condition: an item that chose one takes its closest
 *    candidate when that is a metric with a rule, else the user is asked.
 *  - Two items choosing two metrics: the item that loses least by becoming a filter of the other metric (by the
 *    matcher's scores) becomes that filter; when neither can, the user is asked.
 */
import { baseOf, datesOf, dimsOf, getMetric } from '../metrics/catalog.js';
import type { Dimension } from '../metrics/types.js';
import { emptyForm, type Form } from './form.js';
import { baseFor, type Candidate, type Item, type Matched } from './match.js';
import { rangePeriod, resolvePeriod } from './periods.js';
import type { Reading } from './read.js';
import { candidateKey, chosenCandidate, decidable, NONE, type Choice, type Decision } from './understand.js';

type Filter = Form['filters'][number];

export interface Verified {
  form: Form;
  fixes: string[];
  /** The model filled the choice wrongly: sent back to it once. */
  problem?: string;
  /** Items the model said no candidate means: the user is asked which entry they mean. */
  unclear?: Item[];
  /** The question itself is unclear (a plain count "per month" with no month): asked as is. */
  ask?: { question: string; options: string[] };
}

/** Does the metric select on this stored field itself (qa_running and reopened on status…)? */
const selects = (metricId: string, path: string): boolean =>
  Boolean(getMetric(metricId)?.stages.some((s) => '$match' in s && typeof s['$match'] === 'object' && s['$match'] !== null && path in s['$match']));
/** Does the metric select on status itself? Then a status filter is redundant. */
const setsStatus = (metricId: string): boolean => selects(metricId, 'status');

/** A $match condition that says "no value": missing, null, or an empty list. */
const isEmptyTest = (v: unknown): boolean =>
  v === null || (Array.isArray(v) && !v.length)
  || (typeof v === 'object' && v !== null && (('$exists' in v && (v as { $exists: unknown }).$exists === false) || ('$size' in v && (v as { $size: unknown }).$size === 0)));

/**
 * Does the metric count only rows where this stored field is empty ("Tasks without TL": no assignedToTL)? Then a
 * filter naming a value of that field contradicts it: no row can have both. Read from the metric's own stages.
 */
export function emptiesField(metricId: string, path: string): boolean {
  return Boolean(getMetric(metricId)?.stages.some((s) => {
    const m = '$match' in s ? s['$match'] : undefined;
    if (typeof m !== 'object' || m === null) return false;
    return Object.entries(m as Record<string, unknown>).some(([k, v]) => (k === path || k === `${path}.0`) && isEmptyTest(v));
  }));
}

/** "list them" / "which are those": the previous form, listed. */
export function listPrevious(previous: Form): Form {
  return { ...structuredClone(previous), show: 'list', groupBy: '', groupByExtra: [], timeBucket: '', aggregates: [], having: [], includeZero: false, sortBy: '', limit: 0 };
}

const RECORD_KIND = { person: 'user', project: 'task', website: 'domain', poc: 'poc', annotation: 'annotation' } as const;

/** A details question: the records the reading names. */
export function recordsForm(reading: Reading): Form {
  return { ...emptyForm('record'), records: reading.names.map((n) => ({ kind: RECORD_KIND[n.kind], key: n.text.trim() })) };
}

/** The first breakdown candidate the metric has. */
function pickDim(cands: Matched['breakdown'][number], dims: Record<string, Dimension>): string {
  return cands.find((c) => dims[c.entry.id])?.entry.id ?? '';
}

interface FilterDecision { item: Item; cand: Candidate; d: Decision }

/** The filter one item's decision stands for, on a metric with these fields; a string is the problem. */
function filterFor(x: FilterDecision, dims: Record<string, Dimension>, metricId: string, fixes: string[]): Filter | string | undefined {
  const { item, d } = x;
  let cand = x.cand;
  if (!dims[cand.entry.id]) {
    // A person related some other way than the metric records: the item's closest person field the metric has.
    const other = item.nameKind === 'person' ? item.candidates.find((c) => c.entry.kind === 'field' && dims[c.entry.id]) : undefined;
    if (!other) return `item ${item.n} "${item.text}": metric ${metricId} cannot be filtered by "${cand.entry.id}". Choose another candidate for it, or a metric that has that field.`;
    fixes.push(`item ${item.n} "${item.text}": ${metricId} has no "${cand.entry.id}", used "${other.entry.id}"`);
    cand = other;
  }
  const field = cand.entry.id;
  if (field === 'status' && setsStatus(metricId)) { fixes.push(`dropped redundant filter status="${cand.entry.value ?? ''}" (${metricId} already sets status)`); return undefined; }
  let value = cand.entry.kind === 'value' ? (cand.entry.value ?? '') : d.value.trim();
  if (item.source === 'name') value = item.name ?? value;
  if (!value) return `item ${item.n} "${item.text}": field:${field} needs the value written in the question in "value".`;
  const op = cand.entry.kind === 'value' ? (item.negated ? 'ne' : 'eq') : item.negated && d.op === 'eq' ? 'ne' : d.op;
  return { field, value, op };
}

/**
 * Two items chose two different metrics ("in R&D" -> In-R&D, "terminated" -> Terminated): one of them must be a
 * filter of the other. For each, the best fixed-value candidate the other metric has as a field ("R&D work: yes"),
 * and how much closer the item was to its metric than to that filter; the item that loses least becomes the filter,
 * only when the filter is nearly as close as the metric (at most `maxLoss` below it: "QA Running" never becomes
 * "Assigned to QA"). Changes the lists in place; leaves them when no item can become a filter (the user is asked).
 */
export function resolveTwoMetrics(metricsChosen: { item: Item; id: string }[], filters: FilterDecision[], fixes: string[], maxLoss = 0.12, applies?: Applies): void {
  const ids = [...new Set(metricsChosen.map((m) => m.id))];
  if (ids.length !== 2) return;
  let best: { at: number; alt: Candidate; loss: number; other: string } | undefined;
  metricsChosen.forEach((mc, at) => {
    if (metricsChosen.filter((x) => x.id === mc.id).length > 1) return;
    const other = ids.find((x) => x !== mc.id) as string;
    const metric = getMetric(other);
    if (!metric) return;
    const dims = dimsOf(metric);
    const own = mc.item.candidates.find((c) => c.entry.kind === 'metric' && c.entry.id === mc.id)?.score ?? 0;
    // Never a field the other metric's rows cannot have (the database says so): that filter would only give 0.
    const alt = mc.item.candidates.filter((c) => c.entry.kind === 'value' && dims[c.entry.id] && !(c.entry.id === 'status' && setsStatus(other)) && applies?.(other, c.entry.id) !== false)
      .sort((a, b) => b.score - a.score)[0];
    if (alt && own - alt.score <= maxLoss && (!best || own - alt.score < best.loss)) best = { at, alt, loss: own - alt.score, other };
  });
  if (!best) return;
  const [moved] = metricsChosen.splice(best.at, 1);
  if (!moved) return;
  filters.push({ item: moved.item, cand: best.alt, d: { use: candidateKey(best.alt.entry), value: '', op: 'eq' } });
  fixes.push(`items chose ${ids.join(' and ')}: item ${moved.item.n} "${moved.item.text}" became the filter ${best.alt.entry.label} of ${best.other}`);
}

/**
 * The base metric to use instead of the model's metric, when no item chose a metric: the model's metric counts the
 * same rows as the base (same unit, no measures of its own) but adds a rule, and nothing in the question states it.
 */
export function baseMetric(chosen: string, filters: FilterDecision[], dateItems: number, matched: Matched): { id: string; why: string } | undefined {
  // The base of what the question counts; else, when that cannot hold the filters ("projects" read as tasks, a
  // filter of domains), the base of the rows the model's metric counts.
  const model = getMetric(chosen);
  const own = model ? baseOf(model.unit)?.id : undefined;
  for (const baseId of [...new Set([baseFor(matched), own])]) {
    const r = baseMetricOf(baseId, chosen, filters, dateItems, matched);
    if (r) return r;
  }
  return undefined;
}

function baseMetricOf(baseId: string | undefined, chosen: string, filters: FilterDecision[], dateItems: number, matched: Matched): { id: string; why: string } | undefined {
  const base = baseId ? getMetric(baseId) : undefined;
  if (!base || chosen === base.id) return undefined;
  const model = getMetric(chosen);
  if (model && (model.unit !== base.unit || model.measures?.length || model.rate)) return undefined;
  const dims = dimsOf(base);
  if (!filters.every((x) => dims[x.cand.entry.id] || x.item.nameKind === 'person')) return undefined;
  // The model's metric is what a condition means: offered for it, and it selects on the very field that condition's
  // filter is on ("status Reopened": Reopened selects on status). It states the rule: keep it.
  const sameRule = filters.some((x) => x.item.source === 'condition' && x.item.candidates.some((c) => c.entry.kind === 'metric' && c.entry.id === chosen)
    && Boolean(dims[x.cand.entry.id]) && selects(chosen, dims[x.cand.entry.id]?.path ?? ''));
  if (sameRule) return undefined;
  const ruled = filters.filter((x) => x.item.source === 'condition').length + dateItems + (matched.absorbed?.length ?? 0);
  const conditions = matched.items.filter((i) => i.source === 'condition').length + (matched.absorbed?.length ?? 0);
  if (!model) return { id: base.id, why: `no metric chosen: used ${base.id}, the base metric of ${base.unit}` };
  if (ruled > 0) return { id: base.id, why: `metric ${chosen} replaced by ${base.id}: every condition is a filter or the date, none is ${model.label}` };
  const score = (id: string): number => matched.summaryScores?.[id] ?? 0;
  if (!conditions && matched.summaryScores && score(chosen) <= score(base.id)) return { id: base.id, why: `metric ${chosen} replaced by ${base.id}: the question names no rule and ${chosen} is no closer to it` };
  return undefined;
}

export interface BuildOptions {
  /** Two items with two metrics: how far below its metric a filter may score to replace it (resolveTwoMetrics). */
  filterSwapMargin?: number;
  /** Is this text a person's name in the database (refs.people())? Without it, lost names are not checked. */
  isPerson?: (text: string) => boolean;
  /** Can rows of this metric have this field (refs.fieldApplies)? false only on evidence; undefined = not known. */
  applies?: Applies;
}

/** Can rows of a metric have a field: false only on evidence from the database, undefined when not known. */
export type Applies = (metricId: string, dimId: string) => boolean | undefined;

export function buildForm(choice: Choice, reading: Reading, matched: Matched, previous?: Form, opts: BuildOptions = {}): Verified {
  const fixes: string[] = [];
  const changing = reading.followUp === 'change_previous' && previous?.intent === 'metric';
  const f: Form = changing ? structuredClone(previous) : emptyForm('metric');
  f.intent = 'metric';

  // Each item's decision.
  const unclear: Item[] = [];
  const metricsChosen: { item: Item; id: string }[] = [];
  const dateItems: { item: Item; id: string }[] = [];
  const filterDecisions: FilterDecision[] = [];
  const problems: string[] = [];
  const decided = new Set(decidable(matched).map((i) => i.n));
  for (const item of matched.items) {
    if (!decided.has(item.n)) { fixes.push(`${item.nameKind ?? 'name'} "${item.text}" is not a filter here`); continue; }
    const d = choice.items[String(item.n)];
    if (!d || d.use === NONE) { unclear.push(item); continue; }
    const cand = chosenCandidate(item, d.use);
    if (!cand) { problems.push(`item ${item.n} "${item.text}": "${d.use}" is not one of its candidates.`); continue; }
    // A person's name given as the value of a metric choice, and named by no other item: the metric would drop it.
    const value = d.value?.trim() ?? '';
    if (cand.entry.kind === 'metric' && value && opts.isPerson?.(value)
      && !matched.items.some((i) => i.nameKind === 'person' && i.text.toLowerCase() === value.toLowerCase())) {
      fixes.push(`item ${item.n} "${item.text}": the person ${value} would be lost in ${cand.entry.id}`);
      unclear.push(item);
      continue;
    }
    if (cand.entry.kind === 'metric' && getMetric(cand.entry.id)?.base) {
      const top = item.candidates[0];
      // The condition's closest entry is that base metric: it names the rows counted, no rule.
      if (top?.entry.kind === 'metric' && top.entry.id === cand.entry.id) { fixes.push(`item ${item.n} "${item.text}" names the ${getMetric(cand.entry.id)?.unit ?? 'rows'} counted, not a rule`); continue; }
      const ruled = top?.entry.kind === 'metric' && !getMetric(top.entry.id)?.base ? top.entry.id : undefined;
      if (!ruled) { unclear.push(item); continue; }
      fixes.push(`item ${item.n} "${item.text}": ${cand.entry.id} has no rule of its own, used its closest candidate ${ruled}`);
      metricsChosen.push({ item, id: ruled });
    } else if (cand.entry.kind === 'metric') metricsChosen.push({ item, id: cand.entry.id });
    else if (cand.entry.kind === 'date') dateItems.push({ item, id: cand.entry.id });
    else filterDecisions.push({ item, cand, d });
  }
  if (unclear.length) return { form: f, fixes, unclear };

  resolveTwoMetrics(metricsChosen, filterDecisions, fixes, opts.filterSwapMargin, opts.applies);
  // The metric: the one an item chose, else the model's metric, else (a change) the previous one.
  const itemMetricIds = [...new Set(metricsChosen.map((m) => m.id))];
  if (itemMetricIds.length > 1) {
    const which = metricsChosen.map((m) => `item ${m.item.n} chose ${m.id}`).join(', ');
    problems.push(`${which}: only one metric counts. Keep one metric and cover the other item with a filter from its candidates.`);
  }
  const itemMetric = itemMetricIds[0];
  if (itemMetric) {
    if (choice.metric && choice.metric !== itemMetric) fixes.push(`metric ${choice.metric} replaced by ${itemMetric}, which an item chose`);
    f.metric = itemMetric;
  } else if (choice.metric) {
    f.metric = choice.metric;
  }
  if (!itemMetric && !changing) {
    const base = baseMetric(f.metric, filterDecisions, dateItems.length, matched);
    if (base) { fixes.push(base.why); f.metric = base.id; }
  }
  let metric = getMetric(f.metric);
  if (!metric) return { form: f, fixes, problem: problems[0] ?? 'no metric was chosen: choose one from METRICS.' };
  let dims = dimsOf(metric);

  const fresh: Filter[] = [];
  for (const x of filterDecisions) {
    const r = filterFor(x, dims, metric.id, fixes);
    if (typeof r === 'string') problems.push(r);
    else if (r) fresh.push(r);
  }
  const replaced = new Set(fresh.map((x) => x.field));
  const carried = changing ? f.filters.filter((x) => !replaced.has(x.field) && dims[x.field]) : [];
  for (const x of changing ? f.filters : []) if (!carried.includes(x)) fixes.push(`previous filter ${x.field}="${x.value}" replaced or not on ${metric.id}`);
  const seen = new Set<string>();
  f.filters = [...carried, ...fresh].filter((x) => {
    const k = `${x.field}|${x.op}|${x.value.toLowerCase()}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  // A metric that counts rows where a field is empty, with a filter on a value of that field ("Tasks without TL" for
  // TL X): no row has both. The question counts the rows of that value: the base metric of what it counts.
  const clash = f.filters.find((x) => x.op !== 'exists' && x.op !== 'ne' && dims[x.field] && emptiesField(metric?.id ?? '', dims[x.field]?.path ?? ''));
  if (clash) {
    const options = [baseFor(matched), baseOf(metric.unit)?.id].map((id) => (id ? getMetric(id) : undefined));
    const base = options.find((m) => m && f.filters.every((x) => dimsOf(m)[x.field]));
    if (!base) return { form: f, fixes, problem: `${metric.label} counts rows with no ${dims[clash.field]?.label ?? clash.field}, but the question names one.` };
    fixes.push(`${metric.id} counts rows with no ${clash.field}, and the question names ${clash.field} ${clash.value}: used ${base.id}`);
    f.metric = base.id;
    metric = base;
    dims = dimsOf(base);
  }
  // A filter on a field the metric's rows never have (by the database) can only give 0: the metric the model added
  // gives way to the base metric of its rows; a metric an item chose is asked about.
  const cannot = f.filters.find((x) => opts.applies?.(metric?.id ?? '', x.field) === false);
  if (cannot) {
    const base = itemMetric ? undefined : [baseFor(matched), baseOf(metric.unit)?.id].map((id) => (id ? getMetric(id) : undefined))
      .find((m) => m && f.filters.every((x) => dimsOf(m)[x.field] && opts.applies?.(m.id, x.field) !== false));
    if (!base) return { form: f, fixes, problem: `${metric.label} has no ${dims[cannot.field]?.label ?? cannot.field} on any of its rows.` };
    fixes.push(`${metric.id} rows never have ${cannot.field}: used ${base.id}`);
    f.metric = base.id;
    metric = base;
    dims = dimsOf(base);
  }
  const problem = problems[0];

  // What the reading says directly.
  f.show = reading.action === 'list' ? 'list' : 'count';
  const groups = matched.breakdown.map((c) => pickDim(c, dims));
  reading.breakdownBy.forEach((b, i) => { if (!groups[i]) fixes.push(`dropped breakdown "${b}" (${metric.label} has no such field)`); });
  const groupIds = [...new Set(groups.filter(Boolean))];
  if (groupIds.length || !changing) { f.groupBy = groupIds[0] ?? ''; f.groupByExtra = groupIds.slice(1); }
  else if (f.groupBy && !dims[f.groupBy]) { fixes.push(`previous groupBy ${f.groupBy} is not on ${metric.id}`); f.groupBy = ''; f.groupByExtra = []; }
  // A breakdown by a field a filter holds to one value has one row: "how many did Ajay submit" is not per developer.
  const single = (field: string): boolean => f.filters.filter((x) => x.field === field).length === 1 && f.filters.some((x) => x.field === field && x.op === 'eq');
  const kept = [f.groupBy, ...f.groupByExtra].filter((g) => {
    if (g && single(g)) { fixes.push(`dropped breakdown by ${g}: a filter holds it to one value`); return false; }
    return Boolean(g);
  });
  f.groupBy = kept[0] ?? ''; f.groupByExtra = kept.slice(1);
  // A breakdown that names no field, and no field of the summary was close enough: ask which one (never a plain count).
  if (reading.action === 'breakdown' && !reading.breakdownBy.length && !reading.time.perEach && !f.groupBy && matched.breakdownOptions?.length) {
    const options = [...new Set(matched.breakdownOptions.map((c) => (dims[c.entry.id] ? dims[c.entry.id]?.label : undefined)).filter((x): x is string => Boolean(x)))];
    if (options.length) return { form: f, fixes, ask: { question: `Break down ${metric.label} by what?`, options: options.map((o) => `${metric.label} per ${o}`) } };
  }
  // perEach splits a breakdown into days / months…; a plain count with only "per month" and no month is asked about.
  const t = reading.time;
  const perEach = reading.action === 'breakdown' || f.groupBy ? t.perEach : '';
  if (t.perEach && !perEach) {
    if (t.period || t.from || t.to) fixes.push(`ignored "per ${t.perEach}" on a single count with a period`);
    else return { form: f, fixes, ask: { question: `Do you mean one ${t.perEach} (which one?) or a count for each ${t.perEach}?`, options: [`this ${t.perEach}`, `last ${t.perEach}`, `each ${t.perEach}`] } };
  }
  if (perEach || !changing) f.timeBucket = perEach;
  if (f.groupBy || f.timeBucket) f.show = 'count';

  const { order, top } = reading.ranking;
  if (order || top || !changing) {
    f.sortBy = order === 'least' ? 'count_asc' : order === 'latest' ? 'date_desc' : order === 'oldest' ? 'date_asc' : '';
    f.includeZero = order === 'least' && dims[f.groupBy]?.kind === 'user';
    f.limit = top;
  }

  f.aggregates = [];
  if (reading.measure.fn) {
    const field = pickDim(matched.measure, dims);
    if (field) f.aggregates = [{ fn: reading.measure.fn, field, as: '' }];
    else fixes.push(`dropped ${reading.measure.fn} of "${reading.measure.of}" (${metric.label} has no such number)`);
  }
  f.having = reading.perGroup.op && f.groupBy ? [{ metric: 'count', op: reading.perGroup.op, value: reading.perGroup.value }] : [];

  // Period.
  if (t.period || t.from || t.to || !changing) {
    f.period = ''; f.from = ''; f.to = ''; f.dateField = '';
    if (t.from || t.to) {
      if (rangePeriod(t.from, t.to)) { f.from = t.from; f.to = t.to; } else fixes.push(`dropped invalid range ${t.from}..${t.to}`);
    } else if (t.period) {
      if (resolvePeriod(t.period)) f.period = t.period; else fixes.push(`dropped invalid period "${t.period}"`);
    }
  }
  const dates = datesOf(metric);
  const timed = Boolean(f.period || f.from || f.to || f.timeBucket);
  // The date the period is on: an item that chose a date field, else the reading's "which".
  const which = dateItems.map((d) => d.id).find((id) => dates[id]) ?? (dates[t.which] ? t.which : '');
  for (const d of dateItems) if (!dates[d.id]) fixes.push(`item ${d.item.n} "${d.item.text}": ${metric.label} has no ${d.id} date, used its default date`);
  if (timed && which && which !== metric.defaultDate) f.dateField = which;
  if (!timed) f.dateField = '';

  return problem ? { form: f, fixes, problem } : { form: f, fixes };
}
