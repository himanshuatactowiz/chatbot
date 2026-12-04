/**
 * Step 4 of understanding, in code: turn the model's choice into the form, and check it by structure, not by words.
 *
 *  - Every item of the reading (a condition or a name) is used exactly once: by the metric, or by one filter whose
 *    field is one of that item's candidates. A filter with no item, or with an item already used, is dropped; an
 *    item nothing uses is a problem the model gets once to fix.
 *  - list or count, grouping, ranking, the measure and the period come from the reading, not from the model's choice.
 *  - A follow-up that changes the previous question starts from the previous form; one that lists it reuses it.
 */
import { dimsOf, getMetric } from '../metrics/catalog.js';
import { DATE_FIELDS } from '../metrics/dimensions.js';
import type { Dimension } from '../metrics/types.js';
import { emptyForm, type Form } from './form.js';
import type { Item, Matched } from './match.js';
import { rangePeriod, resolvePeriod } from './periods.js';
import type { Reading } from './read.js';
import type { Choice } from './understand.js';

type Filter = Form['filters'][number];

export interface Verified { form: Form; fixes: string[]; problem?: string }

/** Does the metric select on status itself (qa_running, on_hold…)? Then a status filter is redundant. */
const setsStatus = (metricId: string): boolean =>
  Boolean(getMetric(metricId)?.stages.some((s) => '$match' in s && typeof s['$match'] === 'object' && s['$match'] !== null && 'status' in s['$match']));

const isCandidate = (item: Item, kind: 'metric' | 'field', id: string): boolean =>
  item.candidates.some((c) => (kind === 'metric' ? c.entry.kind === 'metric' : c.entry.kind !== 'metric') && c.entry.id === id);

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

export function buildForm(choice: Choice, reading: Reading, matched: Matched, previous?: Form): Verified {
  const fixes: string[] = [];
  if (choice.intent === 'clarify') {
    return { form: { ...emptyForm('clarify'), clarification: choice.clarification, options: choice.options.slice(0, 4) }, fixes };
  }
  if (choice.intent === 'unsupported') return { form: emptyForm('unsupported'), fixes };

  const changing = reading.followUp === 'change_previous' && previous?.intent === 'metric';
  const f: Form = changing ? structuredClone(previous) : emptyForm('metric');
  f.intent = 'metric';
  if (choice.metric) f.metric = choice.metric;
  const metric = getMetric(f.metric);
  if (!metric) return { form: f, fixes, problem: 'no metric was chosen: choose one from METRICS.' };
  const dims = dimsOf(metric);

  const items = new Map(matched.items.map((i) => [i.n, i]));
  const used = new Set<number>();
  for (const n of choice.metricItems) {
    const item = items.get(n);
    if (!item) continue;
    if (isCandidate(item, 'metric', metric.id)) used.add(n);
    else fixes.push(`metric ${metric.id} does not stand for item ${n} "${item.text}"`);
  }

  // Filters: each must stand for one unused item, with a field that is one of the item's candidates.
  const fresh: Filter[] = [];
  for (const x of choice.filters) {
    const item = items.get(x.item);
    if (!item) { fixes.push(`dropped filter ${x.field}="${x.value}" (no item ${x.item})`); continue; }
    if (used.has(x.item)) { fixes.push(`dropped filter ${x.field}="${x.value}" (item ${x.item} "${item.text}" is already used)`); continue; }
    if (!isCandidate(item, 'field', x.field)) { fixes.push(`dropped filter ${x.field}="${x.value}" (not a candidate of item ${x.item} "${item.text}")`); continue; }
    used.add(x.item);
    if (x.field === 'status' && setsStatus(metric.id)) { fixes.push(`dropped redundant filter status="${x.value}" (${metric.label} already sets status)`); continue; }
    let value = x.value.trim();
    const fixed = item.candidates.filter((c) => c.entry.kind === 'value' && c.entry.id === x.field).map((c) => c.entry.value as string);
    if (!value || (fixed.length === 1 && dims[x.field]?.kind === 'bool')) value = fixed[0] ?? value;
    if (item.source === 'name' && item.nameKind === 'person') value = value || item.text.replace(/\s*\(.*\)$/, '');
    const op = item.negated && (x.op ?? 'eq') === 'eq' ? 'ne' : x.op ?? 'eq';
    fresh.push({ field: x.field, value, op });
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

  // Items nothing used.
  let problem: string | undefined;
  for (const item of matched.items) {
    if (used.has(item.n)) continue;
    if (isCandidate(item, 'metric', metric.id)) { used.add(item.n); continue; }
    if (item.source === 'name' && !item.candidates.length) { fixes.push(`${item.nameKind ?? 'name'} "${item.text}" is not used by ${metric.id}`); continue; }
    problem ??= `item ${item.n} "${item.text}" is not used: cover it with the metric (metricItems) or one filter from its candidates.`;
  }

  // What the reading says directly.
  f.show = reading.action === 'list' ? 'list' : 'count';
  const groups = matched.breakdown.map((c) => pickDim(c, dims));
  reading.breakdownBy.forEach((b, i) => { if (!groups[i]) fixes.push(`dropped breakdown "${b}" (${metric.label} has no such field)`); });
  const groupIds = [...new Set(groups.filter(Boolean))];
  if (groupIds.length || !changing) { f.groupBy = groupIds[0] ?? ''; f.groupByExtra = groupIds.slice(1); }
  else if (f.groupBy && !dims[f.groupBy]) { fixes.push(`previous groupBy ${f.groupBy} is not on ${metric.id}`); f.groupBy = ''; f.groupByExtra = []; }
  if (reading.time.bucket || !changing) f.timeBucket = reading.time.bucket;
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
  const t = reading.time;
  if (t.period || t.from || t.to || !changing) {
    f.period = ''; f.from = ''; f.to = ''; f.dateField = '';
    if (t.from || t.to) {
      if (rangePeriod(t.from, t.to)) { f.from = t.from; f.to = t.to; } else fixes.push(`dropped invalid range ${t.from}..${t.to}`);
    } else if (t.period) {
      if (resolvePeriod(t.period)) f.period = t.period; else fixes.push(`dropped invalid period "${t.period}"`);
    }
  }
  if ((f.period || f.from || f.to || f.timeBucket) && t.which && DATE_FIELDS[metric.collection][t.which] && t.which !== metric.defaultDate) f.dateField = t.which;
  if (!f.period && !f.from && !f.to && !f.timeBucket) f.dateField = '';

  return problem ? { form: f, fixes, problem } : { form: f, fixes };
}
