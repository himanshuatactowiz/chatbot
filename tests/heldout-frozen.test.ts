/**
 * Held-out case files are frozen: every file with "split": "heldout" must have its SHA-256 in
 * tests/frozen-cases.json, and the hash must match. Editing a held-out case (to make it pass) fails this test.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { caseFileHash, caseFileSplits, CASES_DIR } from './cases.js';

const frozen = JSON.parse(readFileSync(resolve(process.cwd(), 'tests', 'frozen-cases.json'), 'utf8')) as Record<string, string>;

describe('held-out case files', () => {
  it('match their frozen hash', () => {
    for (const { file } of caseFileSplits().filter((f) => f.split === 'heldout')) {
      assert.ok(frozen[file], `${file} is held-out but has no hash in tests/frozen-cases.json`);
      assert.equal(caseFileHash(resolve(CASES_DIR, file)), frozen[file], `${file} changed after it was frozen`);
    }
  });

  it('are all still present', () => {
    const files = new Set(caseFileSplits().filter((f) => f.split === 'heldout').map((f) => f.file));
    for (const file of Object.keys(frozen)) assert.ok(files.has(file), `${file} is frozen but missing or no longer held-out`);
  });
});
