/**
 * Unit tests for the structural checks (src/understand/verify.ts): every item of the reading has one decision from its
 * own candidates, and list / grouping / ranking / period come from the reading. No database, no model, no word matching.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyForm, FormSchema } from '../src/understand/form.js';
import type { Candidate, Entry, Item, Matched } from '../src/understand/match.js';
import { emptyReading, type Reading } from '../src/understand/read.js';
import { PickSchema, type Choice, type Decision } from '../src/understand/understand.js';
import { buildForm, emptiesField, listPrevious, recordsForm } from '../src/understand/verify.js';

const c = (entry: Entry, score = 0.8): Candidate => ({ entry, score });
const metric = (id: string, label = id): Entry => ({ kind: 'metric', id, label, text: label });
const value = (id: string, v: string): Entry => ({ kind: 'value', id, value: v, label: `${id}: ${v}`, text: v });
const field = (id: string, dimKind: Entry['dimKind'] = 'user'): Entry => ({ kind: 'field', id, label: id, dimKind, text: id });
const date = (id: string): Entry => ({ kind: 'date', id, label: `${id} date`, text: id });

const item = (n: number, text: string, candidates: Entry[], extra: Partial<Item> = {}): Item =>
  ({ n, source: 'condition', text, negated: false, candidates: candidates.map((e) => c(e)), ...extra });
const matched = (items: Item[], extra: Partial<Matched> = {}): Matched => ({ items, metrics: [c(metric('total'))], breakdown: [], measure: [], units: {}, ...extra });
/** A choice: the metric, and per item number the candidate key it uses (value / op optional). */
const choice = (metricId: string, uses: Record<number, string | Partial<Decision>> = {}): Choice => PickSchema.parse({
  metric: metricId,
  items: Object.fromEntries(Object.entries(uses).map(([n, u]) => [n, typeof u === 'string' ? { use: u } : u])),
});
const reading = (x: Partial<Reading> = {}): Reading => emptyReading({ summary: 's', ...x });
const time = (x: Partial<Reading['time']>): Reading['time'] => ({ period: '', from: '', to: '', which: '', perEach: '', ...x });

const QA_RUNNING = item(1, 'status QA Running', [metric('qa_running'), metric('in_qa_now'), value('qaPersonAssigned', 'yes')]);

describe('buildForm: one decision per item', () => {
  it('an item chosen as the metric sets the metric', () => {
    const v = buildForm(choice('', { 1: 'metric:qa_running' }), reading(), matched([QA_RUNNING]));
    assert.equal(v.problem, undefined);
    assert.equal(v.form.metric, 'qa_running');
    assert.deepEqual(v.form.filters, []);
  });

  it('the metric an item chose wins over a different top-level metric', () => {
    const v = buildForm(choice('total', { 1: 'metric:qa_running' }), reading(), matched([QA_RUNNING]));
    assert.equal(v.form.metric, 'qa_running');
    assert.ok(v.fixes.some((f) => f.includes('replaced by qa_running')));
  });

  it('two items choosing different metrics, neither with a close filter, is a problem (the user is asked)', () => {
    // QA Running's only filter, "Assigned to QA", is far below it: it never replaces the status.
    const QA_RUNNING = { ...item(1, 'status QA Running', []), candidates: [c(metric('qa_running'), 0.9), c(value('qaPersonAssigned', 'yes'), 0.65)] };
    const terminated = item(2, 'terminated', [metric('terminated'), value('status', 'Terminated')]);
    const v = buildForm(choice('', { 1: 'metric:qa_running', 2: 'metric:terminated' }), reading(), matched([QA_RUNNING, terminated]));
    assert.match(v.problem ?? '', /only one metric/);
  });

  it('"none" for an item asks the user instead of guessing (unknown status)', () => {
    const xyzzy = item(1, 'status xyzzy', [metric('in_qa_now'), value('status', 'Reopened')]);
    const v = buildForm(choice('total', { 1: 'none' }), reading(), matched([xyzzy]));
    assert.deepEqual(v.unclear?.map((i) => i.text), ['status xyzzy']);
  });

  it('an item with no decision is treated as "none", never dropped', () => {
    const app = item(1, 'platform app', [value('platform', 'app')]);
    const v = buildForm(choice('total'), reading(), matched([app]));
    assert.equal(v.unclear?.length, 1);
  });

  it('a value candidate becomes its filter; negated items become "ne"', () => {
    const sent = item(1, 'sent to QA', [value('qaReviewed', 'yes')], { negated: true });
    const v = buildForm(choice('total', { 1: 'qaReviewed=yes' }), reading(), matched([sent]));
    assert.deepEqual(v.form.filters, [{ field: 'qaReviewed', value: 'yes', op: 'ne' }]);
  });

  it('a field candidate takes the value written in the question, with its op', () => {
    const delays = item(1, 'delayed more than 2 times', [field('delayedCount', 'number')]);
    const v = buildForm(choice('total', { 1: { use: 'field:delayedCount', value: '2', op: 'gt' } }), reading(), matched([delays]));
    assert.deepEqual(v.form.filters, [{ field: 'delayedCount', value: '2', op: 'gt' }]);
  });

  it('a field candidate with no value is a problem', () => {
    const region = item(1, 'region', [field('region', 'enum')]);
    assert.match(buildForm(choice('total', { 1: 'field:region' }), reading(), matched([region])).problem ?? '', /needs the value/);
  });

  it('a person item fills a user field with the name as written', () => {
    const rahul = item(1, 'Rahul Shah (developer)', [field('developer'), field('tl')], { source: 'name', nameKind: 'person', name: 'Rahul Shah' });
    const v = buildForm(choice('on_hold', { 1: { use: 'field:developer', value: 'rahul' } }), reading(), matched([rahul]));
    assert.deepEqual(v.form.filters, [{ field: 'developer', value: 'Rahul Shah', op: 'eq' }]);
    assert.equal(v.problem, undefined);
  });

  it('a person field the metric lacks falls back to the item\'s next person field the metric has', () => {
    const ajay = item(1, 'Ajay Chauhan (submitted by)', [field('submittedBy'), field('developer')], { source: 'name', nameKind: 'person', name: 'Ajay Chauhan' });
    const v = buildForm(choice('submitted_on_time', { 1: 'field:submittedBy' }), reading(), matched([ajay]));
    assert.deepEqual(v.form.filters, [{ field: 'developer', value: 'Ajay Chauhan', op: 'eq' }]);
    assert.equal(v.problem, undefined);
  });

  it('a non-person field the metric lacks is a problem', () => {
    const outcome = item(1, 'QA failed', [value('qaOutcome', 'QA Fail')]);
    assert.match(buildForm(choice('total', { 1: 'qaOutcome=QA Fail' }), reading(), matched([outcome])).problem ?? '', /cannot be filtered by "qaOutcome"/);
  });

  it('a status filter on a metric that sets status is dropped', () => {
    // The metric is an item's choice, so it states a rule and stays; its status makes the status filter redundant.
    const hold = item(1, 'on hold', [metric('on_hold')]);
    const it2 = item(2, 'terminated', [value('status', 'Terminated'), metric('terminated')]);
    const v = buildForm(choice('on_hold', { 1: 'metric:on_hold', 2: 'status=Terminated' }), reading(), matched([hold, it2]));
    assert.equal(v.form.metric, 'on_hold');
    assert.deepEqual(v.form.filters, []);
    assert.ok(v.fixes.some((f) => f.includes('redundant')));
  });

  it('a project name with no candidates is not a decision', () => {
    const site = item(1, 'bershka.com', [], { source: 'name', nameKind: 'website', name: 'bershka.com' });
    const v = buildForm(choice('total'), reading(), matched([site]));
    assert.equal(v.unclear, undefined);
    assert.equal(v.problem, undefined);
  });

  it('no metric is a problem', () => {
    assert.match(buildForm(choice(''), reading(), matched([])).problem ?? '', /no metric/);
  });
});

describe('buildForm: date items', () => {
  it('a date item covers the item and sets the date the period is on', () => {
    const created = item(1, 'created', [date('created'), metric('pocs')]);
    const v = buildForm(choice('tasks', { 1: 'date:created' }), reading({ time: time({ period: 'last_month' }) }), matched([created]));
    assert.equal(v.problem, undefined);
    assert.deepEqual([v.form.period, v.form.dateField, v.form.filters.length], ['last_month', 'created', 0]);
  });
  it('a date the metric does not have keeps the default date', () => {
    const posted = item(1, 'posted', [date('posted')]);
    const v = buildForm(choice('tasks', { 1: 'date:posted' }), reading({ time: time({ period: 'last_month' }) }), matched([posted]));
    assert.deepEqual([v.form.period, v.form.dateField], ['last_month', '']);
    assert.ok(v.fixes.some((f) => f.includes('no posted date')));
  });
});

describe('buildForm: the reading decides list, grouping, ranking and period', () => {
  const none = matched([]);
  it('"list" lists, without the model choosing it', () => {
    assert.equal(buildForm(choice('qa_running'), reading({ action: 'list' }), none).form.show, 'list');
    assert.equal(buildForm(choice('qa_running'), reading({ action: 'count' }), none).form.show, 'count');
  });
  it('breakdown takes the first candidate field the metric has', () => {
    const m = matched([], { breakdown: [[c(field('nope')), c(field('developer')), c(field('tl'))]] });
    const v = buildForm(choice('kpi_submitted'), reading({ action: 'breakdown', breakdownBy: ['who'], ranking: { order: 'least', top: 10 } }), m);
    assert.equal(v.form.groupBy, 'developer');
    assert.deepEqual([v.form.sortBy, v.form.includeZero, v.form.limit, v.form.show], ['count_asc', true, 10, 'count']);
  });
  it('a breakdown by a field a filter holds to one value is dropped', () => {
    const ajay = item(1, 'Ajay Chauhan', [field('developer')], { source: 'name', nameKind: 'person', name: 'Ajay Chauhan' });
    const m = matched([ajay], { breakdown: [[c(field('developer'))]] });
    const v = buildForm(choice('submitted_delayed', { 1: { use: 'field:developer', value: 'Ajay Chauhan' } }), reading({ breakdownBy: ['person'] }), m);
    assert.deepEqual(v.form.filters.map((x) => x.field), ['developer']);
    assert.equal(v.form.groupBy, '');
    assert.ok(v.fixes.some((f) => f.includes('dropped breakdown by developer')));
  });
  it('period tokens are validated; invalid ones dropped', () => {
    const ok = buildForm(choice('tasks'), reading({ time: time({ period: '2026-03', which: 'created' }) }), none).form;
    assert.deepEqual([ok.period, ok.dateField], ['2026-03', 'created']);
    const bad = buildForm(choice('open'), reading({ time: time({ period: 'someday' }) }), none);
    assert.equal(bad.form.period, '');
    assert.ok(bad.fixes.some((f) => f.includes('invalid period')));
  });  it('perEach splits a breakdown; a plain count "per month" with no month is asked about', () => {
    const split = buildForm(choice('tasks'), reading({ action: 'breakdown', time: time({ perEach: 'month' }) }), none);
    assert.equal(split.form.timeBucket, 'month');
    const asked = buildForm(choice('tasks'), reading({ action: 'count', time: time({ perEach: 'month' }) }), none);
    assert.match(asked.ask?.question ?? '', /each month/);
    const single = buildForm(choice('tasks'), reading({ action: 'count', time: time({ period: 'last_month', perEach: 'month' }) }), none);
    assert.deepEqual([single.form.period, single.form.timeBucket, single.ask], ['last_month', '', undefined]);
  });
});

describe('follow-ups', () => {
  const prev = FormSchema.parse({ intent: 'metric', metric: 'qa_running', filters: [{ field: 'rndWork', value: 'yes' }] });
  it('"which are those 3 tasks" lists the previous answer', () => {
    const f = listPrevious(prev);
    assert.deepEqual([f.metric, f.show, f.filters.length], ['qa_running', 'list', 1]);
  });
  it('a change keeps the previous filters and metric unless replaced', () => {
    const ajay = item(1, 'Ajay', [field('developer')], { source: 'name', nameKind: 'person', name: 'Ajay' });
    const v = buildForm(choice('', { 1: 'field:developer' }), reading({ followUp: 'change_previous' }), matched([ajay]), prev);
    assert.equal(v.form.metric, 'qa_running');
    assert.deepEqual(v.form.filters.map((x) => x.field), ['rndWork', 'developer']);
  });
  it('a new question does not keep the previous filters', () => {
    const v = buildForm(choice('on_hold'), reading(), matched([]), prev);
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

describe('buildForm: a metric of empty fields and a named value of that field', () => {
  // Synthetic names: no test question uses them.
  const tlItem = item(2, 'Meera Kapoor (tl)', [field('tl')], { source: 'name', nameKind: 'person', name: 'Meera Kapoor' });

  it('reads from the metric\'s stages which fields it requires empty', () => {
    assert.equal(emptiesField('unassigned_tl', 'assignedToTL'), true);
    assert.equal(emptiesField('unassigned_dev', 'developers'), true);
    assert.equal(emptiesField('tasks', 'assignedToTL'), false);
    assert.equal(emptiesField('unassigned_tl', 'developers'), false);
  });

  it('"without TL" with a named TL counts the rows of that TL (the base metric), not none', () => {
    const tl = item(1, 'tl', [metric('unassigned_tl')]);
    const v = buildForm(choice('unassigned_tl', { 1: 'metric:unassigned_tl', 2: { use: 'field:tl', value: 'Meera Kapoor' } }), reading(), matched([tl, tlItem]));
    assert.equal(v.form.metric, 'tasks');
    assert.deepEqual(v.form.filters, [{ field: 'tl', value: 'Meera Kapoor', op: 'eq' }]);
    assert.ok(v.fixes.some((f) => /counts rows with no tl/.test(f)));
  });

  it('a person written as the value of a metric choice, and no name item, is asked about (never dropped)', () => {
    const tl = item(1, 'tl', [metric('unassigned_tl')]);
    const isPerson = (t: string): boolean => t.toLowerCase() === 'meera kapoor';
    const v = buildForm(choice('total', { 1: { use: 'metric:unassigned_tl', value: 'Meera Kapoor' } }), reading(), matched([tl]), undefined, { isPerson });
    assert.deepEqual(v.unclear?.map((i) => i.n), [1]);
  });
});

describe('buildForm: a breakdown with no field', () => {
  it('asks what to break down by, offering the closest fields the metric has (never a plain count)', () => {
    const options = [c(field('department', 'enum')), c(field('region', 'enum'))];
    const v = buildForm(choice('tasks'), reading({ action: 'breakdown' }), matched([], { breakdownOptions: options }));
    assert.match(v.ask?.question ?? '', /Break down .* by what\?/);
    assert.equal(v.ask?.options.length, 1); // region is a field of domains, not of tasks
    assert.match(v.ask?.options[0] ?? '', /per Department$/);
  });
  it('a field inferred by the matcher is the breakdown', () => {
    const v = buildForm(choice('tasks'), reading({ action: 'breakdown' }), matched([], { breakdown: [[c(field('department', 'enum'))]] }));
    assert.equal(v.form.groupBy, 'department');
    assert.equal(v.ask, undefined);
  });
});

describe('buildForm: fields the metric\'s rows cannot have (database evidence)', () => {
  const scored = (n: number, text: string, cands: [Entry, number][]): Item => ({ n, source: 'condition', text, negated: false, candidates: cands.map(([e, s]) => c(e, s)) });
  const busy = scored(1, 'being worked on', [[metric('currently_delayed'), 0.65], [value('salesOutcome', 'Project on board'), 0.62]]);
  const inProgress = scored(2, 'in progress', [[metric('in_progress'), 0.89]]);
  const pick = choice('in_progress', { 1: 'metric:currently_delayed', 2: 'metric:in_progress' });

  it('without evidence, two metrics resolve by turning the closer item into a filter (unchanged)', () => {
    const v = buildForm(pick, reading(), matched([busy, inProgress]));
    assert.deepEqual(v.form.filters.map((f) => f.field), ['salesOutcome']);
  });
  it('never turns an item into a filter the other metric\'s rows cannot have: asked about instead', () => {
    const applies = (m: string, d: string): boolean | undefined => (m === 'in_progress' && d === 'salesOutcome' ? false : undefined);
    const v = buildForm(pick, reading(), matched([busy, inProgress]), undefined, { applies });
    assert.match(v.problem ?? '', /only one metric counts/);
  });
  it('a filter an item chose, on a metric an item chose whose rows never have it, is asked about', () => {
    const open = item(1, 'open', [metric('open')]);
    const lost = item(2, 'lost', [value('salesOutcome', 'Lost')]);
    const applies = (m: string, d: string): boolean | undefined => (m === 'open' && d === 'salesOutcome' ? false : undefined);
    const v = buildForm(choice('open', { 1: 'metric:open', 2: 'salesOutcome=Lost' }), reading(), matched([open, lost]), undefined, { applies });
    assert.match(v.problem ?? '', /has no .* on any of its rows/);
  });
});
