/** Unit tests for tests/form-compare.ts: slots compared by meaning. No database, no model. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FormSchema } from '../src/understand/form.js';
import { periodKey, resolveRecordKeys, wrongFields } from './form-compare.js';

const NOW = new Date('2026-12-03T10:00:00Z');
const form = (f: Record<string, unknown>) => FormSchema.parse({ intent: 'metric', metric: 'on_hold', ...f });

describe('form comparison', () => {
  it('compares periods by the range they resolve to', () => {
    assert.deepEqual(wrongFields(form({ period: 'last_month' }), form({ period: '2026-11' }), NOW), []);
    assert.deepEqual(wrongFields(form({ period: 'this_month' }), form({ period: '2026-12' }), NOW), []);
    assert.deepEqual(wrongFields(form({ period: '2026-11' }), form({ from: '2026-11-01', to: '2026-11-30' }), NOW), []);
    assert.deepEqual(wrongFields(form({ period: 'last_month' }), form({ period: '2026-10' }), NOW), ['period']);
  });

  it('compares the date field after the metric default is applied', () => {
    const metric = 'total';
    const def = periodKey(form({ metric, period: '2026-11' }), NOW).split('|')[1] as string;
    assert.ok(def);
    assert.deepEqual(wrongFields(form({ metric, period: '2026-11' }), form({ metric, period: '2026-11', dateField: def }), NOW), []);
  });

  it('compares filters with their operator', () => {
    const eq = form({ filters: [{ field: 'delayedCount', value: '3', op: 'gte' }] });
    const ne = form({ filters: [{ field: 'delayedCount', value: '3', op: 'eq' }] });
    assert.deepEqual(wrongFields(eq, ne, NOW), ['filters']);
  });

  it('reports sortBy and limit differences', () => {
    assert.deepEqual(wrongFields(form({ groupBy: 'developer' }), form({ groupBy: 'developer', sortBy: 'count_asc' }), NOW), ['sortBy']);
    assert.deepEqual(wrongFields(form({ groupBy: 'developer', limit: 5 }), form({ groupBy: 'developer' }), NOW), ['limit']);
  });

  it('ignores text glued to a website address', async () => {
    const stored = [{ key: 'bershka.com/sa/en' }];
    const findSites = async (t: string) => (t.toLowerCase().includes('bershka.com/sa/en') ? stored : []);
    const want = await resolveRecordKeys(FormSchema.parse({ intent: 'record', records: [{ kind: 'domain', key: 'https://www.bershka.com/sa/en/' }] }), findSites);
    const got = await resolveRecordKeys(FormSchema.parse({ intent: 'record', records: [{ kind: 'domain', key: 'https://www.bershka.com/sa/en/--give' }] }), findSites);
    assert.deepEqual(wrongFields(want, got, NOW), []);
  });
});
