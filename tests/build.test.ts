/** Pure tests: catalog integrity, form schema, shortlist, periods and pipeline shapes. No database, no model. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildPipeline } from '../src/metrics/build.js';
import { DIM_IDS, dimsOf, getMetric, METRIC_IDS, METRICS } from '../src/metrics/catalog.js';
import { DATE_FIELDS, DIMENSIONS } from '../src/metrics/dimensions.js';
import { RND_WORK_STAGES, QA_REVIEWED_STAGES } from '../src/metrics/rules.js';
import type { ResolvedFilter } from '../src/understand/check.js';
import type { MetricQuery } from '../src/understand/check.js';
import { formJsonSchema, FormSchema } from '../src/understand/form.js';
import { datesIn, rangePeriod, resolvePeriod } from '../src/understand/periods.js';
import { shortlist } from '../src/understand/shortlist.js';
import { systemPrompt, userPrompt } from '../src/understand/understand.js';

const q = (id: string, extra: Partial<MetricQuery> = {}): MetricQuery => ({ metric: getMetric(id)!, filters: [], show: 'count', limit: 0, notes: [], ...extra });

describe('catalog', () => {
  it('has unique ids and a default date that exists', () => {
    assert.equal(new Set(METRIC_IDS).size, METRIC_IDS.length);
    for (const m of METRICS) assert.ok(DATE_FIELDS[m.collection][m.defaultDate], m.id);
  });
  it('every metric says where its rule comes from and what one row is', () => {
    for (const m of METRICS) {
      assert.ok(m.description.length > 10, m.id);
      assert.ok(m.source && m.unit && m.aliases.length, m.id);
    }
  });
  it('computed fields have a rule, and companions name a metric that exists', () => {
    for (const [id, d] of Object.entries(DIMENSIONS.domains).filter(([, x]) => x.compute)) assert.ok(d.rule && d.path.startsWith('_'), id);
    for (const m of METRICS.filter((x) => x.companion)) assert.ok(getMetric(m.companion!.metric), m.id);
  });
  it('nothing about dashboard pages reaches the model', () => {
    assert.doesNotMatch(systemPrompt('2026-12-04'), /\bpages?\b/i);
    assert.equal('page' in (formJsonSchema() as { properties: Record<string, unknown> }).properties, false);
  });
  it('rate measures exist', () => {
    for (const m of METRICS.filter((x) => x.rate)) assert.ok(m.measures?.some((x) => x.id === m.rate?.measure), m.id);
  });
});

describe('form schema', () => {
  it('offers exactly the catalog ids and dimensions as enums', () => {
    const s = formJsonSchema() as { properties: Record<string, { enum?: string[]; items?: { properties: { field: { enum: string[] } } } }> };
    assert.deepEqual(s.properties['metric']?.enum, ['', ...METRIC_IDS]);
    assert.deepEqual(s.properties['groupBy']?.enum, ['', ...DIM_IDS]);
    assert.deepEqual(s.properties['filters']?.items?.properties.field.enum, DIM_IDS);
  });
  it('fills defaults', () => {
    const f = FormSchema.parse({ intent: 'metric', metric: 'open' });
    assert.deepEqual([f.filters, f.show, f.period], [[], 'count', '']);
  });
});

describe('shortlist', () => {
  const top = (s: string): string | undefined => shortlist(s)[0]?.metric.id;
  for (const [question, id] of [
    ['which domains are overdue?', 'currently_delayed'],
    ['how many task is in submitted delayed?', 'submitted_delayed'],
    ['how many task is on-hold ?', 'on_hold'],
    ['give count of total not feasible domain ?', 'not_feasible'],
    ['how many feasible domains have no sales outcome yet?', 'no_sales_outcome'],
    ['show qa pass rate per person', 'qa_rounds'],
    ['how many domains were ever reopened?', 'ever_reopened'],
  ] as const) it(`${question} -> ${id}`, () => assert.equal(top(question), id));
  for (const [question, id] of [
    ['how many domains are in qa', 'in_qa_now'],
    ['how many domains are in QA Pass', 'qa_pass'],
    ['qa dashboard total', 'qa_rounds'],
  ] as const) it(`${question} -> includes ${id}`, () => assert.ok(shortlist(question).some((c) => c.metric.id === id)));
  it('puts the likely metrics in the prompt', () => {
    assert.match(userPrompt({ question: 'which domains are overdue', hints: { codes: [], sites: [], people: [], dates: [], enums: [] } }), /currently_delayed/);
  });
});

describe('periods', () => {
  const now = new Date('2026-12-03T10:00:00Z');
  it('resolves tokens to [start, end)', () => {
    assert.deepEqual(resolvePeriod('last_month', now), { start: new Date('2026-11-01T00:00:00Z'), end: new Date('2026-12-01T00:00:00Z') });
    assert.deepEqual(resolvePeriod('2026-10', now)?.end, new Date('2026-11-01T00:00:00Z'));
    assert.deepEqual(resolvePeriod('next_7_days', now)?.end, new Date('2026-12-11T00:00:00Z'));
    assert.equal(resolvePeriod('sometime', now), undefined);
  });
  it('treats from/to as inclusive days', () => {
    assert.deepEqual(rangePeriod('2026-11-29', '2026-12-02'), { start: new Date('2026-11-29T00:00:00Z'), end: new Date('2026-12-03T00:00:00Z') });
  });
  it('finds dates written in the question', () => {
    assert.deepEqual(datesIn('how many domain are there in between 29 nov 2026 to 2 dec 2026'), ['2026-11-29', '2026-12-02']);
    assert.deepEqual(datesIn('POC domains in October 2026'), ['2026-10']);
  });
});

describe('pipelines', () => {
  const live = { _id: { $nin: [] } };
  it('count: live records first, then the rule, then one $group with distinct tasks', () => {
    const p = buildPipeline(q('on_hold'), live);
    assert.deepEqual(p[0], { $match: live });
    assert.deepEqual(p[1], { $match: { status: 'On-Hold' } });
    assert.deepEqual(p[2]?.['$group'], { _id: null, rows: { $sum: 1 }, distinct: { $addToSet: '$taskId' } });
  });
  it('joins the task only when something reads it', () => {
    assert.doesNotMatch(JSON.stringify(buildPipeline(q('on_hold'), undefined)), /\$lookup/);
    const tl = q('on_hold', { filters: [{ dim: 'tl', label: 'TL', path: '_task.assignedToTL', kind: 'user', values: ['x'], shown: ['X'] }] });
    const p = buildPipeline(tl, undefined);
    assert.equal(p[0]?.['$lookup']?.as, '_task');
    assert.deepEqual(p.at(-3), { $match: { '_task.assignedToTL': 'x' } });
  });
  const computed = (dim: string, value: unknown = true): ResolvedFilter => {
    const d = DIMENSIONS.domains[dim]!;
    return { dim, label: d.label, path: d.path, kind: d.kind, values: [value], shown: [String(value)], ...(d.compute ? { compute: d.compute } : {}), ...(d.needsTask ? { needsTask: true } : {}) };
  };
  const at = (p: object[], stage: object): number => p.findIndex((s) => JSON.stringify(s) === JSON.stringify(stage));
  it('a computed field runs after the task join and before the metric, then is filtered', () => {
    const p = buildPipeline(q('terminated', { filters: [computed('rndWork')] }), live);
    assert.deepEqual(p[0], { $match: live });
    assert.equal(p[1]?.['$lookup']?.as, '_task');
    const ruleAt = at(p, RND_WORK_STAGES[0]!);
    const statusAt = at(p, { $match: { status: 'Terminated' } });
    assert.ok(ruleAt > 1 && statusAt > ruleAt);
    assert.ok(at(p, { $match: { _rndWork: true } }) > statusAt);
  });
  it('computed fields are added only when used, once each, and combine', () => {
    assert.doesNotMatch(JSON.stringify(buildPipeline(q('terminated'), live)), /_rndWork|_qaReviewed/);
    const p = buildPipeline(q('total', { filters: [computed('rndWork'), computed('qaReviewed')], groupBy: { id: 'qaReviewed', dim: DIMENSIONS.domains['qaReviewed']! } }), live);
    assert.equal(p.filter((s) => JSON.stringify(s) === JSON.stringify(QA_REVIEWED_STAGES[0])).length, 1);
    assert.ok(at(p, RND_WORK_STAGES[0]!) > 0);
  });
  it('filters come after report stages (per-developer rows)', () => {
    const p = buildPipeline(q('performance_report', { filters: [{ dim: 'developer', label: 'Developer', path: 'developers', kind: 'user', values: ['d'], shown: ['D'] }] }), undefined);
    const unwind = p.findIndex((s) => s['$unwind'] === '$developers');
    const filter = p.findIndex((s) => JSON.stringify(s) === JSON.stringify({ $match: { developers: 'd' } }));
    assert.ok(unwind >= 0 && filter > unwind);
  });
  it('group by an array field unwinds it and sorts largest first', () => {
    const m = getMetric('total')!;
    const p = buildPipeline(q('total', { groupBy: { id: 'developer', dim: dimsOf(m)['developer']! }, limit: 5 }), undefined);
    assert.ok(p.some((s) => JSON.stringify(s) === JSON.stringify({ $unwind: { path: '$developers', preserveNullAndEmptyArrays: true } })));
    assert.deepEqual(p.at(-2), { $sort: { rows: -1, _id: 1 } });
    assert.deepEqual(p.at(-1), { $limit: 5 });
  });
  it('period matches the chosen date field', () => {
    const range = { start: new Date('2026-11-01'), end: new Date('2026-12-01') };
    const p = buildPipeline(q('tasks', { period: { field: DATE_FIELDS.tasks['created']!, range, text: '' } }), undefined);
    assert.ok(p.some((s) => JSON.stringify(s) === JSON.stringify({ $match: { createdAt: { $gte: range.start, $lt: range.end } } })));
  });
  it('list returns readable fields, capped', () => {
    const p = buildPipeline(q('currently_delayed', { show: 'list' }), undefined);
    assert.equal(p.at(-1)?.['$project']?.name, 1);
    assert.deepEqual(p.at(-2), { $limit: 300 });
  });
  it('supports exclusion filters (op: ne)', () => {
    const p = buildPipeline(q('open', { filters: [{ dim: 'status', label: 'Status', path: 'status', kind: 'enum', op: 'ne', values: ['On-Hold'], shown: ['On-Hold'] }] }), undefined);
    assert.ok(p.some((s) => JSON.stringify(s) === JSON.stringify({ $match: { status: { $ne: 'On-Hold' } } })));
  });
  it('groups by timeBucket chronologically', () => {
    const p = buildPipeline(q('tasks', { timeBucket: { unit: 'month', field: DATE_FIELDS.tasks['created']! } }), undefined);
    assert.ok(p.some((s) => JSON.stringify(s) === JSON.stringify({ $match: { createdAt: { $type: 'date' } } })));
    const grp = p.find((s) => s['$group']);
    assert.deepEqual(grp?.['$group']?._id, { $dateToString: { format: '%Y-%m', date: '$createdAt' } });
    assert.deepEqual(p.at(-2), { $sort: { _id: 1 } });
  });
  it('builds sum measures and new collection pipelines', () => {
    const work = buildPipeline(q('developer_work_time'), undefined);
    const grp = work.find((s) => s['$group']);
    assert.deepEqual(grp?.['$group']?.totalHours, { $sum: '$developerWork.totalTimeMs' });
    const poc = buildPipeline(q('pocs', { show: 'list', sortBy: 'date_desc' }), undefined);
    assert.deepEqual(poc[0], { $sort: { date: -1, _id: -1 } });
    assert.equal(poc.at(-1)?.['$project']?.ProjectCode, 1);
  });
  it('supports numeric/exists/contains filters, dynamic aggregates, having, multi-groupBy, and count_asc', () => {
    const m = getMetric('total')!;
    const p = buildPipeline(q('total', {
      filters: [
        { dim: 'delayedCount', label: 'Times delayed', path: 'delayedCount', kind: 'number', op: 'gte', values: [2], shown: ['2'] },
        { dim: 'targetDate', label: 'Target', path: 'targetDate', kind: 'date', op: 'exists', values: [false], shown: ['missing'] },
      ],
      groupBy: { id: 'tl', dim: dimsOf(m)['tl']! },
      groupByExtra: [{ id: 'status', dim: dimsOf(m)['status']! }],
      aggregates: [{ id: 'avg_delayedCount', label: 'AVG Times delayed', fn: 'avg', path: 'delayedCount' }],
      having: [{ field: 'rows', label: 'count', op: 'gte', value: 5 }],
      sortBy: 'count_asc',
      limit: 10,
    }), undefined);
    assert.ok(p.some((s) => JSON.stringify(s) === JSON.stringify({ $match: { delayedCount: { $gte: 2 }, targetDate: null } })));
    const grp = p.find((s) => s['$group']);
    assert.deepEqual(grp?.['$group']?._id, { tl: '$_task.assignedToTL', status: '$status' });
    assert.deepEqual(grp?.['$group']?.avg_delayedCount, { $avg: '$delayedCount' });
    assert.ok(p.some((s) => JSON.stringify(s) === JSON.stringify({ $match: { rows: { $gte: 5 } } })));
    assert.deepEqual(p.at(-2), { $sort: { rows: 1, _id: 1 } });
    assert.deepEqual(p.at(-1), { $limit: 10 });
  });
  it('omits pipeline $limit when includeZero is true so runMetric can merge zero-count users', () => {
    const m = getMetric('kpi_submitted')!;
    const p = buildPipeline(q('kpi_submitted', {
      groupBy: { id: 'developer', dim: dimsOf(m)['developer']! },
      sortBy: 'count_asc',
      includeZero: true,
      limit: 5,
    }), undefined);
    assert.ok(!p.some((s) => '$limit' in s));
    assert.deepEqual(p.at(-1), { $sort: { rows: 1, _id: 1 } });
  });
});
