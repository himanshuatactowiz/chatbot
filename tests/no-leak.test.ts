/**
 * No test question is written into what the bot reads (prompts, catalog notes, aliases, descriptions, synonyms,
 * reviewed examples): a case must pass because the bot understood it, not because its words were copied in.
 * Overlaps that existed when this check was added are listed in tests/leak-allow.json; that list may only shrink.
 * Fix a miss with a general mechanism or a description of the rule, never with the question's own words.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { loadCases } from './cases.js';
import { findLeaks, leakKey } from './leak.js';

const ALLOW_PATH = resolve(process.cwd(), 'tests', 'leak-allow.json');
const allowed = new Set((JSON.parse(readFileSync(ALLOW_PATH, 'utf8')) as { allowed: string[] }).allowed);
const found = findLeaks(loadCases()).map(leakKey);

describe('test questions are not written into the bot', () => {
  it('no new phrase of a test question appears in a prompt, note, alias, description, synonym or example', () => {
    const fresh = found.filter((k) => !allowed.has(k));
    assert.deepEqual(fresh, [], `new leaks (source | case | phrase): describe the rule instead of copying the question:\n${fresh.join('\n')}`);
  });

  it('the allow-list only holds leaks that still exist (remove fixed ones from tests/leak-allow.json)', () => {
    const now = new Set(found);
    const stale = [...allowed].filter((k) => !now.has(k));
    assert.deepEqual(stale, [], `no longer leaking, remove from tests/leak-allow.json:\n${stale.join('\n')}`);
  });
});
