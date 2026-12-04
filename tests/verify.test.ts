/**
 * Unit tests for the structural checks (src/understand/verify.ts): every item of the reading is used exactly once,
 * and list / grouping / ranking / period come from the reading. No database, no model, no word matching.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyForm, FormSchema } from '../src/understand/form.js';
import type { Candidate, Entry, Item, Matched } from '../src/understand/match.js';
import { emptyReading, type Reading } from '../src/understand/read.js';
import { PickSchema, type Choice } from '../src/understand/understand.js';
import { buildForm, listPrevious, recordsForm } from '../src/understand/verify.js';

const c = (entry: Entry, score = 0.8): Candidate => ({ entry, score });
const metric = (id: string, label = id): Entry => ({ kind: 'metric', id, label, text: label });
const value = (id: string, v: string): Entry => ({ kind: 'value', id, value: v, label: `${id}: ${v}`, text: v });
const field = (id: string, dimKind: Entry['dimKind'] = 'user'): Entry => ({ kind: 'field', id, label: id, dimKind, text: id });

const item = (n: number, text: string, candidates: Entry[], extra: Partial<Item> = {}): Item =>
  ({ n, source: 'condition', text, negated: false, candidates: candidates.map((e) => c(e)), ...extra });
const matched = (items: Item[], extra: Partial<Matched> = {}): Matched => ({ items, metrics: [c(metric('total'))], breakdown: [], measure: [], ...extra });
const choice = (x: Partial<Choice>): Choice => PickSchema.parse(x);
const reading = (x: Partial<Reading> = {}): Reading => emptyReading({ summary: 's', ...x });

const QA_RUNNING = item(1, 'status QA Running', [metric('qa_running'), metric('in_qa_now'), value('qaPersonAssigned', 'yes')]);

describe('buildForm: each item used exactly once', () => {
  it('a filter with no item is dropped (no invented "assigned to QA")', () => {
    const v = buildForm(choice({ metric: 'qa_running', metricItems: [1], filters: [{ item: 9, field: 'qaPersonAssigned', value: 'yes', op: 'eq' }] }), reading(), matched([QA_RUNNING]));
    assert.deepEqual(v.form.filters, []);
    assert.equal(v.problem, undefined);
    assert.ok(v.fixes.some((f) => f.includes('no item 9')));
  });

  it('an item already used by the metric cannot also be a filter', () => {
    const v = buildForm(choice({ metric: 'qa_running', metricItems: [1], filters: [{ item: 1, field: 'qaPersonAssigned', value: 'yes', op: 'eq' }] }), reading(), matched([QA_RUNNING]));
    assert.deepEqual(v.form.filters, []);
    assert.ok(v.fixes.some((f) => f.includes('already used')));
  });

  it('a filter field must be one of its item\'s candidates', () => {
    const v = buildForm(choice({ metric: 'total', filters: [{ item: 1, field: 'developer', value: 'QA', op: 'eq' }] }), reading(), matched([QA_RUNNING]));
    assert.deepEqual(v.form.filters, []);
    assert.match(v.problem ?? '', /item 1 "status QA Running" is not used/);
  });

  it('an item the chosen metric stands for counts as used even if not listed', () => {
    const v = buildForm(choice({ metric: 'qa_running' }), reading(), matched([QA_RUNNING]));
    assert.equal(v.problem, undefined);
    assert.equal(v.form.metric, 'qa_running');
  });

  it('an unused item is a problem for the one repair', () => {
    const delayed = item(2, 'assigned to a QA person', [value('qaPersonAssigned', 'yes')]);
    const v = buildForm(choice({ metric: 'qa_running', metricItems: [1] }), reading(), matched([QA_RUNNING, delayed]));
    assert.match(v.problem ?? '', /item 2/);
  });

  it('bool values come from the candidate; negated items become "ne"', () => {
    const sent = item(1, 'sent to QA', [value('qaReviewed', 'yes')], { negated: true });
    const v = buildForm(choice({ metric: 'total', filters: [{ item: 1, field: 'qaReviewed', value: '', op: 'eq' }] }), reading(), matched([sent]));
    assert.deepEqual(v.form.filters, [{ field: 'qaReviewed', value: 'yes', op: 'ne' }]);
  });

  it('a person item fills a user field with the name', () => {
    const rahul = item(1, 'Rahul Shah (developer)', [field('developer'), field('tl')], { source: 'name', nameKind: 'person' });
    const v = buildForm(choice({ metric: 'on_hold', filters: [{ item: 1, field: 'developer', value: 'Rahul Shah', op: 'eq' }] }), reading(), matched([rahul]));
    assert.deepEqual(v.form.filters, [{ field: 'developer', value: 'Rahul Shah', op: 'eq' }]);
    assert.equal(v.problem, undefined);
  });

  it('a status filter on a metric that sets status is dropped', () => {
    const it1 = item(1, 'terminated', [value('status', 'Terminated'), metric('terminated')]);
    const v = buildForm(choice({ metric: 'on_hold', filters: [{ item: 1, field: 'status', value: 'Terminated', op: 'eq' }] }), reading(), matched([it1]));
    assert.deepEqual(v.form.filters, []);
    assert.ok(v.fixes.some((f) => f.includes('redundant')));
  });

  it('no metric is a problem', () => {
    assert.match(buildForm(choice({}), reading(), matched([])).problem ?? '', /no metric/);
  });
});

describe('buildForm: the reading decides list, grouping, ranking and period', () => {
  const none = matched([]);
  it('"list" lists, without the model choosing it', () => {
    assert.equal(buildForm(choice({ metric: 'qa_running' }), reading({ action: 'list' }), none).form.show, 'list');
    assert.equal(buildForm(choice({ metric: 'qa_running' }), reading({ action: 'count' }), none).form.show, 'count');
  });
  it('breakdown takes the first candidate field the metric has', () => {
    const m = matched([], { breakdown: [[c(field('nope')), c(field('developer')), c(field('tl'))]] });
    const v = buildForm(choice({ metric: 'kpi_submitted' }), reading({ action: 'breakdown', breakdownBy: ['who'], ranking: { order: 'least', top: 10 } }), m);
    assert.equal(v.form.groupBy, 'developer');
    assert.deepEqual([v.form.sortBy, v.form.includeZero, v.form.limit, v.form.show], ['count_asc', true, 10, 'count']);
  });
  it('period tokens are validated; invalid ones dropped', () => {
    const ok = buildForm(choice({ metric: 'tasks' }), reading({ time: { period: '2026-03', from: '', to: '', which: 'created', bucket: '' } }), none).form;
    assert.deepEqual([ok.period, ok.dateField], ['2026-03', 'created']);
    const bad = buildForm(choice({ metric: 'open' }), reading({ time: { period: 'someday', from: '', to: '', which: '', bucket: '' } }), none);
    assert.equal(bad.form.period, '');
    assert.ok(bad.fixes.some((f) => f.includes('invalid period')));
  });
});

describe('follow-ups', () => {
  const prev = FormSchema.parse({ intent: 'metric', metric: 'qa_running', filters: [{ field: 'rndWork', value: 'yes' }] });
  it('"which are those 3 tasks" lists the previous answer', () => {
    const f = listPrevious(prev);
    assert.deepEqual([f.metric, f.show, f.filters.length], ['qa_running', 'list', 1]);
  });
  it('a change keeps the previous filters and metric unless replaced', () => {
    const ajay = item(1, 'Ajay', [field('developer')], { source: 'name', nameKind: 'person' });
    const v = buildForm(choice({ filters: [{ item: 1, field: 'developer', value: 'Ajay', op: 'eq' }] }), reading({ followUp: 'change_previous' }), matched([ajay]), prev);
    assert.equal(v.form.metric, 'qa_running');
    assert.deepEqual(v.form.filters.map((x) => x.field), ['rndWork', 'developer']);
  });
  it('a new question does not keep the previous filters', () => {
    const v = buildForm(choice({ metric: 'on_hold' }), reading(), matched([]), prev);
    assert.deepEqual(v.form.filters, []);
  });
});

describe('details', () => {
  it('names become records', () => {
    const f = recordsForm(reading({ kind: 'details', names: [{ kind: 'project', text: 'RD-655', as: '' }, { kind: 'person', text: 'Ajay', as: '' }] }));
    assert.deepEqual(f.records, [{ kind: 'task', key: 'RD-655' }, { kind: 'user', key: 'Ajay' }]);
    assert.equal(emptyForm('record').intent, f.intent);
  });
});
