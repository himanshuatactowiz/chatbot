/** How a filled form is compared with a case's expected form (tests/forms.ts and tests/normalize.test.ts). */
import { siteKey } from '../src/refs.js';
import type { Form } from '../src/understand/form.js';

const loose = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const filters = (f: Form): string => f.filters.map((x) => `${x.field}=${loose(x.value)}`).sort().join(',');
const records = (f: Form): string => f.records.map((r) => `${r.kind}=${r.kind === 'domain' ? siteKey(r.key).slice(0, 25) : loose(r.key)}`).sort().join(',');
const period = (f: Form): string => `${f.period}|${f.from}|${f.to}|${f.dateField}`;

export const FORM_FIELDS: [string, (want: Form, got: Form) => boolean][] = [
  ['intent', (w, g) => w.intent === g.intent],
  ['metric', (w, g) => w.intent !== 'metric' || w.metric === g.metric],
  ['page', (w, g) => w.intent !== 'metric' || w.page === g.page],
  ['filters', (w, g) => w.intent !== 'metric' || filters(w) === filters(g)],
  ['groupBy', (w, g) => w.intent !== 'metric' || w.groupBy === g.groupBy],
  ['show', (w, g) => w.intent !== 'metric' || Boolean(w.groupBy) || w.show === g.show],
  ['period', (w, g) => w.intent !== 'metric' || period(w) === period(g)],
  ['records', (w, g) => w.intent !== 'record' || records(w) === records(g)],
];

/** The fields where `got` differs from `want` (empty = right). */
export const wrongFields = (want: Form, got: Form): string[] => FORM_FIELDS.filter(([, ok]) => !ok(want, got)).map(([k]) => k);
