/**
 * The form clean-up (src/understand/normalize.ts) against the model's real mistakes: every wrong form qwen3:8b wrote
 * in a test:forms run (tests/fixtures/forms-*.json) must come out as the case's expected form, and every expected
 * form must pass through unchanged (the clean-up never breaks a right form). No database, no model.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { Refs } from '../src/refs.js';
import { compactForm, FormSchema, type Form } from '../src/understand/form.js';
import { findHints } from '../src/understand/hints.js';
import { normalizeForm } from '../src/understand/normalize.js';
import { loadCaseFiles } from './cases.js';
import { wrongFields } from './form-compare.js';

/** Reference data the hints need, without a database. */
const PEOPLE = ['Ajay Chauhan', 'Ajay Prajapati', 'Krushil Gajjar', 'Vaibhav Kot', 'Khushbu Kumari', 'Shivam Soni'];
const fakeRefs = {
  codesIn: async (t: string) => [...new Set([...t.matchAll(/\b(RD|OPS)-(\d+)\b/gi)].map((m) => `${(m[1] as string).toUpperCase()}-${m[2] as string}`))],
  urlsIn: (t: string) => Refs.prototype.urlsIn.call(undefined, t),
  people: async () => PEOPLE.map((name) => ({ name })),
} as unknown as Refs;

/** Mistakes the clean-up cannot fix from the wording alone (the metric itself is a judgement call). */
const KNOWN: Record<string, string> = {
  'core-22': '"domains completed last month": the model picks the Submitted card instead of all domains',
  'tms-21': '"R&D domains Ajay completed": the model does not pick the developer summary',
};

const cases = new Map(loadCaseFiles().filter((c) => c.form).map((c) => [c.id, c]));
const fixtures = readdirSync('tests/fixtures').filter((f) => f.startsWith('forms-')).flatMap((file) =>
  Object.entries((JSON.parse(readFileSync(`tests/fixtures/${file}`, 'utf8')) as { forms: Record<string, unknown> }).forms).map(([id, raw]) => ({ file, id, raw })));

const clean = async (raw: unknown, q: string): Promise<Form> => normalizeForm(FormSchema.parse(raw), q, await findHints(q, fakeRefs)).form;

describe('clean-up fixes the model\'s real mistakes', () => {
  for (const { id, raw } of fixtures) {
    const c = cases.get(id);
    it(`${id}: ${c?.q.slice(0, 60) ?? '?'}`, async () => {
      assert.ok(c, `no case ${id}`);
      const got = await clean(raw, c.q);
      const wrong = wrongFields(FormSchema.parse(c.form), got);
      if (KNOWN[id]) assert.ok(wrong.length > 0, `${id} is listed as a known miss but now passes: remove it from KNOWN`);
      else assert.deepEqual(wrong, [], `still wrong: ${wrong.join(', ')}\n  want ${JSON.stringify(c.form)}\n  got  ${JSON.stringify(compactForm(got))}`);
    });
  }
});

describe('clean-up keeps right forms as they are', () => {
  for (const c of cases.values()) {
    it(`${c.id}: ${c.q.slice(0, 60)}`, async () => {
      const want = FormSchema.parse(c.form);
      const wrong = wrongFields(want, await clean(c.form, c.q));
      assert.deepEqual(wrong, [], `changed: ${wrong.join(', ')}`);
    });
  }
});

describe('follow-ups keep what the previous question set', () => {
  it('"and for Ajay Chauhan?" keeps the period and grouping', async () => {
    const previous = FormSchema.parse({ intent: 'metric', metric: 'open', period: 'last_month', groupBy: 'status' });
    const q = 'and for Ajay Chauhan?';
    const raw = FormSchema.parse({ ...previous, filters: [{ field: 'developer', value: 'Ajay Chauhan' }] });
    const got = normalizeForm(raw, q, await findHints(q, fakeRefs), previous).form;
    assert.deepEqual([got.period, got.groupBy, got.filters], ['last_month', 'status', [{ field: 'developer', value: 'Ajay Chauhan' }]]);
  });
  it('"what about last week" keeps the developer filter', async () => {
    const previous = FormSchema.parse({ intent: 'metric', metric: 'open', filters: [{ field: 'developer', value: 'Ajay Chauhan' }] });
    const q = 'what about last week';
    const got = normalizeForm(FormSchema.parse({ ...previous, period: 'last_week' }), q, await findHints(q, fakeRefs), previous).form;
    assert.deepEqual([got.period, got.filters.length], ['last_week', 1]);
  });
});
