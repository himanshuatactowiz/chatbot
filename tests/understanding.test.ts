/**
 * Pure tests for the accuracy machinery: word overlap in matching, the base metric, agreement of several picks, the
 * example bank, and the catalog notes the pick prompt shows. No database, no model.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { baseOf, getMetric, METRICS } from '../src/metrics/catalog.js';
import { DISTINCT } from '../src/metrics/distinct.js';
import { agree, formKey, optionQuestion } from '../src/understand/consensus.js';
import { describeForm, ExampleBank, examplesBlock, loadExamples, type Example } from '../src/understand/examples.js';
import { emptyForm, FormSchema } from '../src/understand/form.js';
import { baseFor, buildEntries, Lexical, tokens, type Candidate, type Entry, type Item, type Matched } from '../src/understand/match.js';
import { emptyReading } from '../src/understand/read.js';
import { PickSchema, pickUserPrompt, type Choice } from '../src/understand/understand.js';
import { buildForm, type Verified } from '../src/understand/verify.js';

const c = (entry: Entry, score = 0.8): Candidate => ({ entry, score });
const metric = (id: string): Entry => ({ kind: 'metric', id, label: id, text: id });
const value = (id: string, v: string): Entry => ({ kind: 'value', id, value: v, label: `${id}: ${v}`, text: v });
const item = (n: number, text: string, candidates: Entry[]): Item => ({ n, source: 'condition', text, negated: false, candidates: candidates.map((e) => c(e)) });
/** Units as match.ts computes them: every metric of `unit` scores 0.9, the rest 0.5. */
const unitsFor = (unit: string): Record<string, number> => Object.fromEntries(METRICS.map((m) => [m.id, m.unit === unit ? 0.9 : 0.5]));
const matched = (items: Item[], extra: Partial<Matched> = {}): Matched => ({ items, metrics: [], breakdown: [], measure: [], units: {}, ...extra });
const choice = (metricId: string, uses: Record<number, string> = {}): Choice =>
  PickSchema.parse({ metric: metricId, items: Object.fromEntries(Object.entries(uses).map(([n, use]) => [n, { use }])) });

describe('word overlap (BM25)', () => {
  it('drops a plural "s" and splits on anything but letters, digits and &', () => {
    assert.deepEqual(tokens('Operations projects, R&D!'), ['operation', 'project', 'r&d']);
    assert.deepEqual(tokens('class'), ['class']);
  });
  it('ranks the entry that contains the rare word first, scaled to 1', () => {
    const lex = new Lexical(['Task type R&D', 'Department Operations', 'Task type POC']);
    const s = lex.scores('type operations');
    assert.equal(s[1], 1);
    assert.ok((s[1] ?? 0) > (s[0] ?? 0));
  });
  it('gives zeros when no word is shared', () => {
    assert.deepEqual(new Lexical(['alpha', 'beta']).scores('gamma'), [0, 0]);
  });
  it('works over the real catalog text', () => {
    const entries = buildEntries();
    const s = new Lexical(entries.map((e) => e.text)).scores('department operations');
    const best = entries[s.indexOf(1)];
    assert.equal(best?.id, 'department');
  });
});

describe('base metric', () => {
  it('is at most one per unit, and exists for domains, tasks and people', () => {
    const units = METRICS.filter((m) => m.base).map((m) => m.unit);
    assert.equal(new Set(units).size, units.length);
    assert.equal(baseOf('domains')?.id, 'total');
    assert.equal(baseOf('tasks')?.id, 'tasks');
    assert.equal(baseOf('people')?.id, 'people');
  });
  it('is found from what the question counts', () => {
    assert.equal(baseFor(matched([], { units: unitsFor('domains') })), 'total');
    assert.equal(baseFor(matched([])), undefined);
  });
  it('replaces a metric of the same rows when every condition became a filter', () => {
    const lost = item(1, 'not won', [value('salesOutcome', 'Lost'), metric('no_sales_outcome')]);
    const v = buildForm(choice('no_sales_outcome', { 1: 'salesOutcome=Lost' }), emptyReading({ summary: 's' }), matched([lost], { units: unitsFor('domains') }));
    assert.equal(v.form.metric, 'total');
    assert.deepEqual(v.form.filters, [{ field: 'salesOutcome', value: 'Lost', op: 'eq' }]);
    assert.ok(v.fixes.some((f) => f.includes('replaced by total')));
  });
  it('replaces it when the only condition was the period\'s date', () => {
    const r = emptyReading({ summary: 's', time: { period: 'last_month', from: '', to: '', which: 'completed', perEach: '' } });
    const v = buildForm(choice('completed_after_target'), r, matched([], { units: unitsFor('domains'), absorbed: ['completed'] }));
    assert.equal(v.form.metric, 'total');
    assert.equal(v.form.dateField, 'completed');
  });
  it('with no condition, keeps a metric closer to the question than the base, else uses the base', () => {
    const r = emptyReading({ summary: 's' });
    const keep = buildForm(choice('on_hold'), r, matched([], { units: unitsFor('domains'), summaryScores: { on_hold: 0.8, total: 0.6 } }));
    assert.equal(keep.form.metric, 'on_hold');
    const swap = buildForm(choice('in_qa_now'), r, matched([], { units: unitsFor('domains'), summaryScores: { in_qa_now: 0.55, total: 0.7 } }));
    assert.equal(swap.form.metric, 'total');
  });
  it('never replaces a metric that counts other rows or has measures of its own (a report)', () => {
    const dept = item(1, 'department R&D', [value('department', 'R&D')]);
    const r = emptyReading({ summary: 's' });
    const report = buildForm(choice('performance_report', { 1: 'department=R&D' }), r, matched([dept], { units: unitsFor('domains') }));
    assert.equal(report.form.metric, 'performance_report');
    const other = buildForm(choice('tasks', { 1: 'department=R&D' }), r, matched([dept], { units: unitsFor('domains') }));
    assert.equal(other.form.metric, 'tasks');
  });
  it('an item that chose a metric always wins', () => {
    const open = item(1, 'open', [metric('open')]);
    const v = buildForm(choice('tasks', { 1: 'metric:open' }), emptyReading({ summary: 's' }), matched([open], { units: unitsFor('tasks') }));
    assert.equal(v.form.metric, 'open');
  });
});

describe('agreement of several picks', () => {
  const ok = (metricId: string, filters: Verified['form']['filters'] = []): Verified => ({ form: { ...emptyForm('metric'), metric: metricId, filters }, fixes: [] });
  const picks = (ids: string[]): Choice[] => ids.map((id) => choice(id));
  const build = (ch: Choice): Verified => ok(ch.metric);

  it('goes on with the first pick when all agree', () => {
    const a = agree(picks(['open', 'open', 'open']), build, 'unanimous');
    assert.equal(a.ask, undefined);
    assert.deepEqual(a.votes, [3, 3]);
  });
  it('majority: goes on with what most picks give', () => {
    const a = agree(picks(['tasks', 'open', 'open']), build, 'majority');
    assert.equal(a.ask, undefined);
    assert.equal(a.verified.form.metric, 'open');
    assert.deepEqual(a.votes, [2, 3]);
  });
  it('asks with one option per reading when they disagree', () => {
    const a = agree(picks(['tasks', 'open', 'open']), build, 'unanimous');
    assert.deepEqual(a.ask, ['how many Tasks (projects)', 'how many Open domains']);
    const split = agree(picks(['qa_pending', 'review_pending', 'in_qa_now']), build, 'majority');
    assert.equal(split.ask?.length, 3);
  });
  it('compares filters regardless of order and case', () => {
    const k1 = formKey(ok('total', [{ field: 'developer', value: 'Ajay', op: 'eq' }, { field: 'active', value: 'yes', op: 'eq' }]));
    const k2 = formKey(ok('total', [{ field: 'active', value: 'YES', op: 'eq' }, { field: 'developer', value: 'ajay', op: 'eq' }]));
    assert.equal(k1, k2);
  });
  it('writes options as questions that can be asked again', () => {
    const f = { ...emptyForm('metric'), metric: 'open', filters: [{ field: 'developer', value: 'Ajay Chauhan', op: 'eq' as const }], period: 'last_month' };
    assert.equal(optionQuestion(f), 'how many Open domains with Developer Ajay Chauhan last month');
  });
});

describe('example bank', () => {
  const ex = (id: string, q: string, metricId: string): Example => ({ id, q, form: { ...emptyForm('metric'), metric: metricId } });
  /** Questions that share a first word are close (1), others far (0). */
  const embedder = async (texts: string[]): Promise<number[][]> => texts.map((t) => (t.startsWith('how') ? [1, 0] : [0, 1]));

  it('returns the closest examples above the minimum, leaving out what skip says', async () => {
    const bank = new ExampleBank(embedder, [ex('a', 'how many open', 'open'), ex('b', 'how many total', 'total'), ex('c', 'list x', 'total')]);
    const all = await bank.similar('how many pending', 4, 0.5);
    assert.deepEqual(all.map((s) => s.example.id).sort(), ['a', 'b']);
    const loo = await bank.similar('how many pending', 4, 0.5, (e) => e.id === 'a');
    assert.deepEqual(loo.map((s) => s.example.id), ['b']);
    assert.deepEqual(await bank.similar('how many pending', 0, 0.5), []);
  });
  it('loads only tuned, active cases with a form (never held-out or paraphrase), plus config/examples.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'examples-'));
    const cases = join(dir, 'cases.json'); const extra = join(dir, 'examples.json');
    writeFileSync(cases, JSON.stringify({ cases: [
      { id: 't', q: 'tuned', status: 'active', form: { intent: 'metric', metric: 'open' } },
      { id: 'p', q: 'para', split: 'paraphrase', status: 'active', form: { intent: 'metric', metric: 'open' } },
      { id: 'h', q: 'held', split: 'heldout', status: 'active', form: { intent: 'metric', metric: 'open' } },
      { id: 'w', q: 'waiting', status: 'awaiting-definition', form: { intent: 'metric', metric: 'open' } },
      { id: 'n', q: 'no form', status: 'active' },
    ] }));
    writeFileSync(extra, JSON.stringify([{ id: 'log-1', q: 'from the logs', form: { intent: 'metric', metric: 'total' } }]));
    assert.deepEqual(loadExamples(cases, extra).map((e) => e.id), ['t', 'log-1']);
  });
  it('the real bank has no held-out or paraphrase case', () => {
    const ids = new Set(loadExamples().map((e) => e.id));
    assert.ok(ids.size > 50);
    assert.equal([...ids].some((id) => id.startsWith('ho-')), false);
  });
  it('describes a form in the words the prompts use', () => {
    const f = FormSchema.parse({ intent: 'metric', metric: 'people', filters: [{ field: 'role', value: 'Developer' }, { field: 'active', value: 'yes' }] });
    assert.equal(describeForm(f), 'metric:people (People); filters: role = Developer, active = yes');
    assert.equal(describeForm(FormSchema.parse({ intent: 'record', records: [{ kind: 'task', key: 'RD-655' }] })), 'details of task RD-655');
    assert.equal(examplesBlock([]).length, 0);
  });
});

describe('pick prompt shows what each metric counts', () => {
  it('every note names a real metric, and is never embedded', () => {
    const texts = buildEntries().map((e) => e.text).join('\n');
    for (const [id, note] of Object.entries(DISTINCT)) {
      assert.ok(getMetric(id), `DISTINCT names unknown metric ${id}`);
      assert.equal(getMetric(id)?.distinct, note);
      assert.equal(texts.includes(note), false, `${id}: the note is embedded`);
    }
  });
  it('item lines carry the user\'s words, the metric\'s rule and how it differs; the base is marked', () => {
    const it1: Item = { ...item(1, 'status Rejected', [metric('rejected'), metric('qa_reject')]), said: 'rejected by QA' };
    const prompt = pickUserPrompt({ question: 'how many domains got rejected by QA', reading: emptyReading({ summary: 's' }), matched: matched([it1]), extraMetrics: ['total'] });
    assert.match(prompt, /user's words: "rejected by QA"/);
    assert.ok(prompt.includes(DISTINCT['qa_reject'] ?? '?'));
    assert.match(prompt, /- total \(counts domains\): All domains, BASE/);
  });
});
