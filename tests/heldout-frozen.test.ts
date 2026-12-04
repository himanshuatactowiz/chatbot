/**
 * Held-out cases are frozen: every case in tests/cases.json with "split": "heldout" must have its SHA-256 in
 * tests/frozen-cases.json (keyed by case id), and the hash must match. Editing a held-out case (to make it pass)
 * fails this test.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { caseHash, readCasesFile } from './cases.js';

const frozen = JSON.parse(readFileSync(resolve(process.cwd(), 'tests', 'frozen-cases.json'), 'utf8')) as Record<string, string>;
const heldout = readCasesFile().cases.filter((c) => c.split === 'heldout');

describe('held-out cases', () => {
  it('match their frozen hash', () => {
    for (const c of heldout) {
      assert.ok(frozen[c.id], `${c.id} is held-out but has no hash in tests/frozen-cases.json`);
      assert.equal(caseHash(c), frozen[c.id], `${c.id} changed after it was frozen`);
    }
  });

  it('are all still present', () => {
    const ids = new Set(heldout.map((c) => c.id));
    for (const id of Object.keys(frozen)) assert.ok(ids.has(id), `${id} is frozen but missing or no longer held-out`);
  });
});
