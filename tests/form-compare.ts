/**
 * How a filled form is compared with a case's expected form (tests/forms.ts, tests/form-compare.test.ts).
 *
 * Slots are compared by what they mean, not how they are written: a period by the date range it resolves to (and the
 * date field it applies to, after the metric's default), a filter with its operator, a website by its site key.
 * Whether two different forms give the same answer is a separate score (tests/result-compare.ts).
 */
import { datesOf, getMetric } from '../src/metrics/catalog.js';
import { siteKey } from '../src/refs.js';
import type { Form } from '../src/understand/form.js';
import { rangePeriod, resolvePeriod } from '../src/understand/periods.js';

const loose = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const filters = (f: Form): string => f.filters.map((x) => `${x.field}${x.op}${loose(x.value)}`).sort().join(',');
const records = (f: Form): string => f.records.map((r) => `${r.kind}=${r.kind === 'domain' ? siteKey(r.key) : loose(r.key)}`).sort().join(',');

/** The date field a period or time bucket applies to, as checkForm resolves it (unknown field -> the default). */
function dateFieldOf(f: Form): string {
  const metric = getMetric(f.metric);
  if (!metric) return f.dateField;
  return f.dateField && datesOf(metric)[f.dateField] ? f.dateField : metric.defaultDate;
}

/** The period as the range it covers on `now` plus its date field: "last_month" and "2026-11" are equal on 2026-12-03. */
export function periodKey(f: Form, now: Date): string {
  const has = Boolean(f.period || f.from || f.to);
  const range = !has ? undefined : f.from || f.to ? rangePeriod(f.from, f.to) : resolvePeriod(f.period, now);
  const span = !has ? 'none' : range ? `${range.start.toISOString()}..${range.end.toISOString()}` : `invalid:${f.period}|${f.from}|${f.to}`;
  return `${span}|${has || f.timeBucket ? dateFieldOf(f) : ''}`;
}

type Check = (want: Form, got: Form, now: Date) => boolean;
const forMetric = (ok: Check): Check => (w, g, now) => w.intent !== 'metric' || ok(w, g, now);

export const FORM_FIELDS: [string, Check][] = [
  ['intent', (w, g) => w.intent === g.intent],
  ['metric', forMetric((w, g) => w.metric === g.metric)],
  ['page', forMetric((w, g) => w.page === g.page)],
  ['filters', forMetric((w, g) => filters(w) === filters(g))],
  ['groupBy', forMetric((w, g) => w.groupBy === g.groupBy)],
  ['show', forMetric((w, g) => Boolean(w.groupBy) || w.show === g.show)],
  ['sortBy', forMetric((w, g) => w.sortBy === g.sortBy)],
  ['limit', forMetric((w, g) => w.limit === g.limit)],
  ['period', forMetric((w, g, now) => periodKey(w, now) === periodKey(g, now))],
  ['records', (w, g) => w.intent !== 'record' || records(w) === records(g)],
];

/** The fields where `got` differs from `want` (empty = right). Periods are resolved on `now`. */
export const wrongFields = (want: Form, got: Form, now = new Date()): string[] =>
  FORM_FIELDS.filter(([, ok]) => !ok(want, got, now)).map(([k]) => k);

/**
 * Website records as the stored site they name, so text glued to an address ("…/sa/en/--give") does not count as a
 * different website. `findSites` is Refs.findSites (stored websites only); a key that names no single stored site
 * is left as written.
 */
export async function resolveRecordKeys(f: Form, findSites: (text: string) => Promise<{ key: string }[]>): Promise<Form> {
  const out = await Promise.all(f.records.map(async (r) => {
    if (r.kind !== 'domain') return r;
    const keys = [...new Set((await findSites(r.key)).map((s) => s.key))];
    return keys.length === 1 ? { ...r, key: keys[0] as string } : r;
  }));
  return { ...f, records: out };
}
