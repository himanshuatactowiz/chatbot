/** The model config file is required: a missing file is an error, never silent defaults. */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('throws with the absolute path when the file is missing', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cfg-')), 'model.json');
    assert.throws(() => loadConfig(path), (e: Error) => e.message === `Config file not found: ${path}`);
  });

  it('reads the file when it exists', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cfg-')), 'model.json');
    writeFileSync(path, JSON.stringify({ chatModel: 'some-model:1b' }));
    assert.equal(loadConfig(path).chatModel, 'some-model:1b');
  });
});
