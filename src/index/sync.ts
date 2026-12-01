import type { Db } from 'mongodb';
import type { ModelConfig } from '../config/schema.js';
import { embedDocuments } from '../llm/ollama.js';
import type { StoredDoc, StoredIndex } from '../types.js';
import { sha256 } from '../util.js';
import { buildDocuments } from './builders.js';
import { loadIndex, saveIndex } from './store.js';

export interface SyncResult {
  index: StoredIndex;
  total: number;
  added: number;
  updated: number;
  removed: number;
  reused: number;
}

/** Texts per /api/embed request. Larger batches amortise HTTP + scheduling overhead (nomic-embed-text is small). */
const BATCH = 64;

/**
 * Incremental sync: rebuild text docs from Mongo, compare content hashes with the stored index and
 * embed only what is new/changed. A different embedding model forces a full rebuild.
 */
export async function syncIndex(
  db: Db,
  cfg: ModelConfig,
  opts: { force?: boolean; log?: (m: string) => void } = {},
): Promise<SyncResult> {
  const log = opts.log ?? (() => undefined);
  const existing = opts.force ? undefined : loadIndex();
  const reusable = existing && existing.embedModel === cfg.embedModel ? existing : undefined;
  if (existing && !reusable) log(`Embedding model changed (${existing.embedModel} -> ${cfg.embedModel}); rebuilding index.`);

  const docs = await buildDocuments(db, log);
  const old = new Map<string, StoredDoc>((reusable?.docs ?? []).map((d) => [d.id, d]));
  const seen = new Set<string>();
  const kept: StoredDoc[] = [];
  const todo: { doc: (typeof docs)[number]; hash: string; isNew: boolean }[] = [];

  for (const d of docs) {
    seen.add(d.id);
    const hash = sha256(d.text);
    const prev = old.get(d.id);
    if (prev && prev.hash === hash) kept.push({ ...prev, title: d.title, type: d.type });
    else todo.push({ doc: d, hash, isNew: !prev });
  }
  const removed = [...old.keys()].filter((id) => !seen.has(id)).length;

  const started = Date.now();
  const embedded: StoredDoc[] = [];
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    const vectors = await embedDocuments(cfg, batch.map((b) => b.doc.text));
    batch.forEach((b, j) => {
      const vector = vectors[j];
      if (!vector) throw new Error(`Missing embedding for ${b.doc.id}`);
      embedded.push({ ...b.doc, hash: b.hash, vector });
    });
    const done = Math.min(i + BATCH, todo.length);
    const rate = done / Math.max((Date.now() - started) / 1000, 0.001);
    const eta = Math.round((todo.length - done) / Math.max(rate, 0.001));
    log(`  embedding ${done}/${todo.length}  (${rate.toFixed(1)} docs/s, ~${eta}s left)`);
  }

  const index: StoredIndex = { version: 1, embedModel: cfg.embedModel, builtAt: new Date().toISOString(), docs: [...kept, ...embedded] };
  if (todo.length > 0 || removed > 0 || !reusable) saveIndex(index);

  return {
    index,
    total: index.docs.length,
    added: todo.filter((t) => t.isNew).length,
    updated: todo.filter((t) => !t.isNew).length,
    removed,
    reused: kept.length,
  };
}
