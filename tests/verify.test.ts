/**
 * Unit tests for quote-based form verification (src/understand/verify.ts) and synonym-based enum hints.
 * No database, no model.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Refs } from '../src/refs.js';
import { FormSchema } from '../src/understand/form.js';
import { findHints } from '../src/understand/hints.js';
import { isFollowUp, quoteIn, verifyForm } from '../src/understand/verify.js';

const PEOPLE = ['Ajay Chauhan', 'Ajay Prajapati', 'Vaibhav Kot', 'Khushbu Kumari'];
const fakeRefs = {
  codesIn: async (t: string) => [...new Set([...t.matchAll(/\b(RD|OPS)-(\d+)\b/gi)].map((m) => `${(m[1] as string).toUpperCase()}-${m[2] as string}`))],
  urlsIn: (t: string) => Refs.prototype.urlsIn.call(undefined, t),
  people: async () => PEOPLE.map((name) => ({ name })),
} as unknown as Refs;

describe('quoteIn', () => {
  it('matches ignoring case, whitespace and punctuation', () => {
    assert.equal(quoteIn('On-Hold', 'how many domains are on hold?'), true);
    assert.equal(quoteIn('RD-655', 'what is the status of rd 655'), true);
  });

  it('allows typos with similarity >= 0.85', () => {
    assert.equal(quoteIn('under development', 'how many domains are under devlopment?'), true);
  });

  it('allows non-contiguous word quotes like "tasks completed" from "tasks are completed"', () => {
    assert.equal(quoteIn('tasks completed', 'how many tasks are completed'), true);
    assert.equal(quoteIn('tasks not completed yet', 'how many tasks are not completed yet'), true);
  });

  it('rejects missing or empty quotes', () => {
    assert.equal(quoteIn('', 'how many domains are open?'), false);
    assert.equal(quoteIn('last month', 'how many domains are open?'), false);
    assert.equal(quoteIn('all', 'how many domains are open?'), false);
  });
});

describe('verifyForm', () => {
  it('removes a filter, groupBy or period whose quote is missing from the question', async () => {
    const q = 'how many domains are on hold?';
    const hints = await findHints(q, fakeRefs);
    const raw = FormSchema.parse({
      intent: 'metric',
      metric: 'on_hold',
      metricQuote: 'on hold',
      filters: [{ field: 'developer', value: 'developer', quote: '' }, { field: 'status', value: 'all', quote: 'all' }],
      groupBy: 'status',
      groupByQuote: 'per status',
      period: 'last_month',
      periodQuote: 'last month',
      dateField: 'created',
    });
    const { form, fixes } = verifyForm(raw, q, hints);
    assert.equal(form.metric, 'on_hold');
    assert.deepEqual(form.filters, []);
    assert.equal(form.groupBy, '');
    assert.equal(form.period, '');
    assert.equal(form.dateField, '');
    assert.ok(fixes.length >= 4);
  });

  it('drops timeBucket when groupByQuote is missing', async () => {
    const q = 'how many tasks were created?';
    const hints = await findHints(q, fakeRefs);
    const raw = FormSchema.parse({
      intent: 'metric',
      metric: 'tasks',
      metricQuote: 'tasks',
      timeBucket: 'month',
      groupByQuote: 'per month',
    });
    const { form, fixes } = verifyForm(raw, q, hints);
    assert.equal(form.timeBucket, '');
    assert.ok(fixes.some((x) => x.includes('timeBucket')));
  });

  it('drops unquoted aggregates and having clauses', async () => {
    const q = 'how many domains are open?';
    const hints = await findHints(q, fakeRefs);
    const raw = FormSchema.parse({
      intent: 'metric',
      metric: 'open',
      metricQuote: 'open',
      aggregates: [{ fn: 'avg', field: 'delayedCount', quote: 'average delay' }],
      having: [{ metric: 'count', op: 'gte', value: 5, quote: 'at least 5' }],
    });
    const { form, fixes } = verifyForm(raw, q, hints);
    assert.deepEqual(form.aggregates, []);
    assert.deepEqual(form.having, []);
    assert.ok(fixes.length >= 2);
  });

  it('keeps values whose quote has a typo', async () => {
    const q = 'how many domains are under devlopment?';
    const hints = await findHints(q, fakeRefs);
    const raw = FormSchema.parse({
      intent: 'metric',
      metric: 'under_development',
      metricQuote: 'under development',
    });
    const { form, problem } = verifyForm(raw, q, hints);
    assert.equal(form.metric, 'under_development');
    assert.equal(problem, undefined);
  });

  it('raises a FormProblem when a recognised code is left unused', async () => {
    const q = 'what is the target date of RD-655?';
    const hints = await findHints(q, fakeRefs);
    const raw = FormSchema.parse({
      intent: 'metric',
      metric: 'total',
      metricQuote: 'target date',
    });
    const { problem } = verifyForm(raw, q, hints);
    assert.ok(problem && problem.includes('RD-655'));
  });

  it('keeps follow-ups quoting the previous question or carrying over fields', async () => {
    const prevQ = 'how many domains are open last month per status?';
    const prev = FormSchema.parse({
      intent: 'metric',
      metric: 'open',
      metricQuote: 'open',
      period: 'last_month',
      periodQuote: 'last month',
      groupBy: 'status',
      groupByQuote: 'per status',
    });
    const q = 'and for Ajay Chauhan?';
    const hints = await findHints(q, fakeRefs);
    const raw = FormSchema.parse({
      ...prev,
      filters: [{ field: 'developer', value: 'Ajay Chauhan', quote: 'Ajay Chauhan' }],
    });
    const { form, problem } = verifyForm(raw, q, hints, prev, prevQ);
    assert.equal(problem, undefined);
    assert.equal(form.period, 'last_month');
    assert.equal(form.groupBy, 'status');
    assert.equal(form.filters.length, 1);
  });

  it('keeps only the quoted words for person filters so partial names ask instead of guessing', async () => {
    const q = 'how many domains is Ajay working on';
    const hints = await findHints(q, fakeRefs);
    const raw = FormSchema.parse({
      intent: 'metric',
      metric: 'total',
      metricQuote: 'domains',
      filters: [{ field: 'developer', value: 'Ajay Chauhan', quote: 'Ajay' }],
    });
    const { form, problem } = verifyForm(raw, q, hints);
    assert.equal(problem, undefined);
    assert.equal(form.filters[0]?.value, 'Ajay');
  });

  it('drops redundant status filter when the metric already sets status', async () => {
    const q = 'how many domains are waiting for review';
    const hints = await findHints(q, fakeRefs);
    const raw = FormSchema.parse({
      intent: 'metric',
      metric: 'review_pending',
      metricQuote: 'waiting for review',
      filters: [{ field: 'status', value: 'ReviewPending', quote: 'waiting for review' }],
    });
    const { form, problem } = verifyForm(raw, q, hints);
    assert.equal(problem, undefined);
    assert.deepEqual(form.filters, []);
  });

  it('recognises enum values from catalog synonyms in hints', async () => {
    const q = 'how many deals did we not win?';
    const hints = await findHints(q, fakeRefs);
    assert.ok(hints.enums.some((e) => e.field === 'salesOutcome' && e.value === 'Lost'));

    const q2 = 'how many people lead a team?';
    const hints2 = await findHints(q2, fakeRefs);
    assert.ok(hints2.enums.some((e) => e.field === 'role' && e.value === 'TL'));
  });
});

describe('verifyForm: dashboard pages', () => {
  const noHints = { codes: [], sites: [], people: [], dates: [], enums: [] };

  it('"in rnd" next to another status means the R&D page', () => {
    const q = 'how many of the domains which are in rnd are terminated';
    const raw = FormSchema.parse({ intent: 'metric', metric: 'terminated', metricQuote: 'terminated', filters: [{ field: 'status', value: 'in-R&D', quote: 'in rnd' }] });
    const { form } = verifyForm(raw, q, noHints);
    assert.deepEqual([form.page, form.filters], ['rnd', []]);
  });

  it('department R&D without the word department means the R&D page on a domain metric', () => {
    const q = 'how many rnd domains are terminated';
    const raw = FormSchema.parse({ intent: 'metric', metric: 'terminated', metricQuote: 'terminated', filters: [{ field: 'department', value: 'R&D', quote: 'rnd' }] });
    assert.equal(verifyForm(raw, q, noHints).form.page, 'rnd');
  });

  it('keeps department R&D when the question says department', () => {
    const q = 'how many domains of the R&D department are terminated';
    const raw = FormSchema.parse({ intent: 'metric', metric: 'terminated', metricQuote: 'terminated', filters: [{ field: 'department', value: 'R&D', quote: 'R&D department' }] });
    const { form } = verifyForm(raw, q, noHints);
    assert.deepEqual([form.page, form.filters.map((f) => f.field)], ['', ['department']]);
  });

  it('keeps department R&D on a task metric (tasks have no page)', () => {
    const q = 'how many R&D tasks are there';
    const raw = FormSchema.parse({ intent: 'metric', metric: 'tasks', metricQuote: 'tasks', filters: [{ field: 'department', value: 'R&D', quote: 'R&D' }] });
    const { form } = verifyForm(raw, q, noHints);
    assert.deepEqual([form.page, form.filters.map((f) => f.field)], ['', ['department']]);
  });

  it('drops a page the question does not name, and a page on a non-domain metric', () => {
    const a = verifyForm(FormSchema.parse({ intent: 'metric', metric: 'terminated', metricQuote: 'terminated', page: 'rnd', pageQuote: 'R&D page' }), 'how many domains are terminated', noHints);
    assert.equal(a.form.page, '');
    const b = verifyForm(FormSchema.parse({ intent: 'metric', metric: 'people', metricQuote: 'people', page: 'rnd', pageQuote: 'r&d page' }), 'how many people on the r&d page', noHints);
    assert.equal(b.form.page, '');
  });

  it('a follow-up keeps the previous page; a new question with its own subject does not', () => {
    const previous = FormSchema.parse({ intent: 'metric', metric: 'in_rnd', metricQuote: 'in rnd', page: 'rnd', pageQuote: 'r&d tasks page' });
    const prevQ = 'how many domains are in rnd on the r&d tasks page';
    const follow = verifyForm(FormSchema.parse({ intent: 'metric', metric: 'terminated', metricQuote: 'terminated' }), 'how many are terminated', noHints, previous, prevQ);
    assert.equal(follow.form.page, 'rnd');
    const fresh = verifyForm(FormSchema.parse({ intent: 'metric', metric: 'terminated', metricQuote: 'terminated' }), 'how many domains are terminated', noHints, previous, prevQ);
    assert.equal(fresh.form.page, '');
  });

  it('isFollowUp', () => {
    assert.equal(isFollowUp('how many are terminated'), true);
    assert.equal(isFollowUp('and for Ajay?'), true);
    assert.equal(isFollowUp('list them'), true);
    assert.equal(isFollowUp('how many domains are on hold'), false);
  });
});
