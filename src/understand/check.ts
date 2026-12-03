/**
 * Checks a filled form against the catalog and resolves what the user typed into real values: people -> user ids,
 * project codes -> task ids, words -> stored values, period tokens -> date ranges.
 *
 * Two kinds of failure:
 *   FormProblem        the model filled the form wrongly (a field the metric doesn't have, a person nobody named);
 *                      fed back to the model once to fix
 *   ClarifyError /     the question itself is ambiguous or names something that doesn't exist; shown to the user
 *   UnknownValueError
 */
import { datesOf, dimsOf, getMetric, getPage, PAGE_IDS } from '../metrics/catalog.js';
import type { DateField, Dimension, Metric, Page } from '../metrics/types.js';
import type { Refs } from '../refs.js';
import type { Form } from './form.js';
import { describePeriod, rangePeriod, resolvePeriod, type Period } from './periods.js';

export class FormProblem extends Error {}

export type FilterOp = Form['filters'][number]['op'];
export type HavingOp = Form['having'][number]['op'];
export type AggFn = Form['aggregates'][number]['fn'];

export interface ResolvedFilter { dim: string; label: string; path: string; kind: Dimension['kind']; op?: FilterOp; values: unknown[]; shown: string[] }
export interface ResolvedAggregate { id: string; label: string; fn: AggFn; path: string }
export interface ResolvedHaving { field: string; label: string; op: HavingOp; value: number }

export interface MetricQuery {
  metric: Metric;
  /** The dashboard page named in the question; absent = whole system, not named. */
  page?: Page;
  filters: ResolvedFilter[];
  groupBy?: { id: string; dim: Dimension };
  groupByExtra?: { id: string; dim: Dimension }[];
  timeBucket?: { unit: 'day' | 'week' | 'month' | 'year'; field: DateField };
  aggregates?: ResolvedAggregate[];
  having?: ResolvedHaving[];
  includeZero?: boolean;
  show: 'count' | 'list';
  sortBy?: Form['sortBy'];
  limit: number;
  period?: { field: DateField; range: Period; text: string };
  notes: string[];
}

const loose = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const YES = /^(yes|true|y|1|active)$/i;
const NO = /^(no|false|n|0|inactive)$/i;

/** A person or project the model put in the form must be written in the question (or the previous question). */
function grounded(value: string, text: string): boolean {
  const t = loose(text);
  if (t.includes(loose(value))) return true;
  const words = text.toLowerCase().split(/[^a-z0-9]+/);
  return value.toLowerCase().split(/\s+/).filter(Boolean).every((w) => words.includes(w.replace(/[^a-z0-9]/g, '')));
}

export async function checkForm(form: Form, refs: Refs, groundText: string): Promise<MetricQuery> {
  const metric = getMetric(form.metric);
  if (!metric) throw new FormProblem(form.metric ? `"${form.metric}" is not a metric id.` : 'intent is "metric" but no metric was chosen.');
  let page: Page | undefined;
  if (form.page) {
    page = getPage(form.page);
    if (!page) throw new FormProblem(`"${form.page}" is not a page id. Pages: ${PAGE_IDS.join(', ')}.`);
    if (metric.collection !== 'domains') throw new FormProblem(`page "${form.page}" counts domains, but metric ${metric.id} does not; leave page out.`);
  }
  const dims = dimsOf(metric);
  const allowed = Object.keys(dims).join(', ');
  const notes: string[] = [];

  // Filters: same field + op twice = either value (for eq/ne).
  const byKey = new Map<string, { field: string; op: FilterOp; raws: string[] }>();
  for (const f of form.filters) {
    if (!f.value.trim()) continue;
    if (!dims[f.field]) throw new FormProblem(`metric ${metric.id} cannot be filtered by "${f.field}". Its fields: ${allowed}.`);
    const op: FilterOp = f.op ?? 'eq';
    const key = `${f.field}:${op}`;
    const entry = byKey.get(key) ?? { field: f.field, op, raws: [] };
    entry.raws.push(f.value.trim());
    byKey.set(key, entry);
  }
  const filters: ResolvedFilter[] = [];
  for (const { field, op, raws } of byKey.values()) {
    const dim = dims[field] as Dimension;
    const values: unknown[] = [];
    const shown: string[] = [];
    for (const raw of raws) {
      if (op === 'exists') {
        if (!YES.test(raw) && !NO.test(raw)) throw new FormProblem(`exists filter for ${field} takes yes or no, not "${raw}".`);
        values.push(YES.test(raw)); shown.push(YES.test(raw) ? 'present' : 'missing');
      } else if (op === 'contains') {
        values.push(raw); shown.push(`"${raw}"`);
      } else if (dim.kind === 'user') {
        if (!grounded(raw, groundText)) throw new FormProblem(`the question does not name the person "${raw}"; leave that filter out.`);
        const p = await refs.onePerson(raw);
        values.push(p.id); shown.push(p.name);
      } else if (dim.kind === 'task') {
        if (!grounded(raw, groundText)) throw new FormProblem(`the question does not name the project "${raw}"; leave that filter out.`);
        const t = await refs.taskId(raw);
        values.push(t.id); shown.push(t.code);
      } else if (dim.kind === 'bool') {
        if (!YES.test(raw) && !NO.test(raw)) throw new FormProblem(`${field} takes yes or no, not "${raw}".`);
        values.push(YES.test(raw)); shown.push(YES.test(raw) ? 'yes' : 'no');
      } else if (dim.kind === 'number') {
        const n = Number(raw);
        if (!Number.isFinite(n)) throw new FormProblem(`${field} takes a number, not "${raw}".`);
        values.push(n); shown.push(String(n));
      } else if (dim.kind === 'date') {
        const d = new Date(raw);
        if (Number.isNaN(d.getTime())) throw new FormProblem(`${field} takes a date, not "${raw}".`);
        values.push(d); shown.push(raw);
      } else {
        const known = dim.values ?? (await refs.values(metric.collection === 'domains' && dim.path.startsWith('_task.') ? 'tasks' : metric.collection, dim.path.replace(/^_task\./, '')));
        const v = await refs.resolveValue(dim.label, raw, known);
        values.push(v); shown.push(v);
      }
    }
    filters.push({ dim: field, label: dim.label, path: dim.path, kind: dim.kind, op, values, shown });
  }

  let groupBy: MetricQuery['groupBy'];
  if (form.groupBy) {
    const dim = dims[form.groupBy];
    if (!dim) throw new FormProblem(`metric ${metric.id} cannot be grouped by "${form.groupBy}". Its fields: ${allowed}.`);
    groupBy = { id: form.groupBy, dim };
  }

  const groupByExtra: { id: string; dim: Dimension }[] = [];
  for (const id of form.groupByExtra ?? []) {
    if (!id || id === form.groupBy) continue;
    const dim = dims[id];
    if (!dim) throw new FormProblem(`metric ${metric.id} cannot be grouped by "${id}". Its fields: ${allowed}.`);
    if (!groupByExtra.some((g) => g.id === id)) groupByExtra.push({ id, dim });
  }

  const aggregates: ResolvedAggregate[] = [];
  for (const a of form.aggregates ?? []) {
    const dim = dims[a.field];
    if (!dim) throw new FormProblem(`metric ${metric.id} has no field "${a.field}" to aggregate. Its fields: ${allowed}.`);
    const id = (a.as || `${a.fn}_${a.field}`).replace(/[^a-zA-Z0-9_]/g, '_');
    const label = a.as.trim() || `${a.fn.toUpperCase()} ${dim.label}`;
    aggregates.push({ id, label, fn: a.fn, path: dim.path });
  }

  const having: ResolvedHaving[] = [];
  for (const h of form.having ?? []) {
    const key = h.metric.trim();
    const field = key === 'count' || key === 'rows' ? 'rows'
      : key === 'rate' && metric.rate ? '_rate'
        : key;
    const ok = field === 'rows' || field === 'distinct' || field === '_rate'
      || Boolean(metric.measures?.some((m) => m.id === field))
      || aggregates.some((a) => a.id === field);
    if (!ok) throw new FormProblem(`having cannot filter on "${h.metric}" for ${metric.id}.`);
    having.push({ field, label: h.metric, op: h.op, value: h.value });
  }

  const dates = datesOf(metric);
  let dateFieldId = form.dateField || metric.defaultDate;
  if (form.dateField && !dates[form.dateField] && (form.from || form.to || form.period || form.timeBucket)) {
    notes.push(`${metric.label} has no "${form.dateField}" date; the ${dates[metric.defaultDate]?.label ?? metric.defaultDate} date was used.`);
    dateFieldId = metric.defaultDate;
  }
  const resolvedDateField = (dates[dateFieldId] ?? dates[metric.defaultDate]) as DateField;

  let timeBucket: MetricQuery['timeBucket'];
  if (form.timeBucket) {
    timeBucket = { unit: form.timeBucket, field: resolvedDateField };
  }

  let period: MetricQuery['period'];
  if (form.from || form.to || form.period) {
    const range = form.from || form.to ? rangePeriod(form.from, form.to) : resolvePeriod(form.period);
    if (!range) throw new FormProblem(`period "${form.period || `${form.from}..${form.to}`}" is not valid. Use a token (today, last_month, 2026-10, last_7_days…) or from/to as YYYY-MM-DD.`);
    period = { field: resolvedDateField, range, text: `${resolvedDateField.label} ${describePeriod(range)}` };
  }

  return {
    metric,
    ...(page ? { page } : {}),
    filters,
    ...(groupBy ? { groupBy } : {}),
    ...(groupByExtra.length ? { groupByExtra } : {}),
    ...(timeBucket ? { timeBucket } : {}),
    ...(aggregates.length ? { aggregates } : {}),
    ...(having.length ? { having } : {}),
    ...(form.includeZero ? { includeZero: true } : {}),
    show: form.show,
    ...(form.sortBy ? { sortBy: form.sortBy } : {}),
    limit: form.limit,
    ...(period ? { period } : {}),
    notes,
  };
}
