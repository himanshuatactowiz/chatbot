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
import { datesOf, dimsOf, getMetric } from '../metrics/catalog.js';
import type { DateField, Dimension, Metric } from '../metrics/types.js';
import type { Refs } from '../refs.js';
import type { Form } from './form.js';
import { describePeriod, rangePeriod, resolvePeriod, type Period } from './periods.js';

export class FormProblem extends Error {}

export interface ResolvedFilter { dim: string; label: string; path: string; kind: Dimension['kind']; values: unknown[]; shown: string[] }

export interface MetricQuery {
  metric: Metric;
  filters: ResolvedFilter[];
  groupBy?: { id: string; dim: Dimension };
  show: 'count' | 'list';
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
  const dims = dimsOf(metric);
  const allowed = Object.keys(dims).join(', ');
  const notes: string[] = [];

  // Filters: same field twice = either value.
  const byField = new Map<string, string[]>();
  for (const f of form.filters) {
    if (!f.value.trim()) continue;
    if (!dims[f.field]) throw new FormProblem(`metric ${metric.id} cannot be filtered by "${f.field}". Its fields: ${allowed}.`);
    byField.set(f.field, [...(byField.get(f.field) ?? []), f.value.trim()]);
  }
  const filters: ResolvedFilter[] = [];
  for (const [field, raws] of byField) {
    const dim = dims[field] as Dimension;
    const values: unknown[] = [];
    const shown: string[] = [];
    for (const raw of raws) {
      if (dim.kind === 'user') {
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
      } else {
        const known = dim.values ?? (await refs.values(metric.collection === 'domains' && dim.path.startsWith('_task.') ? 'tasks' : metric.collection, dim.path.replace(/^_task\./, '')));
        const v = await refs.resolveValue(dim.label, raw, known);
        values.push(v); shown.push(v);
      }
    }
    filters.push({ dim: field, label: dim.label, path: dim.path, kind: dim.kind, values, shown });
  }

  let groupBy: MetricQuery['groupBy'];
  if (form.groupBy) {
    const dim = dims[form.groupBy];
    if (!dim) throw new FormProblem(`metric ${metric.id} cannot be grouped by "${form.groupBy}". Its fields: ${allowed}.`);
    groupBy = { id: form.groupBy, dim };
  }

  let period: MetricQuery['period'];
  if (form.from || form.to || form.period) {
    const range = form.from || form.to ? rangePeriod(form.from, form.to) : resolvePeriod(form.period);
    if (!range) throw new FormProblem(`period "${form.period || `${form.from}..${form.to}`}" is not valid. Use a token (today, last_month, 2026-10, last_7_days…) or from/to as YYYY-MM-DD.`);
    const dates = datesOf(metric);
    let fieldId = form.dateField || metric.defaultDate;
    if (!dates[fieldId]) {
      notes.push(`${metric.label} has no "${form.dateField}" date; the ${dates[metric.defaultDate]?.label ?? metric.defaultDate} date was used.`);
      fieldId = metric.defaultDate;
    }
    const field = dates[fieldId] as DateField;
    period = { field, range, text: `${field.label} ${describePeriod(range)}` };
  }

  return { metric, filters, ...(groupBy ? { groupBy } : {}), show: form.show, limit: form.limit, ...(period ? { period } : {}), notes };
}
