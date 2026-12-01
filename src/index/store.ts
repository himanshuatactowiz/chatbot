import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DocType, StoredDoc, StoredIndex } from '../types.js';

export const INDEX_PATH = resolve(process.cwd(), 'data', 'index.json');

export function loadIndex(path: string = INDEX_PATH): StoredIndex | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as StoredIndex;
    return parsed.version === 1 ? parsed : undefined;
  } catch {
    return undefined; // corrupt file => rebuild
  }
}

export function saveIndex(index: StoredIndex, path: string = INDEX_PATH): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(index), 'utf8');
}

export interface SearchHit {
  doc: StoredDoc;
  score: number;
}

/**
 * Vectors packed into one contiguous Float32Array per loaded index (built lazily, once per docs array).
 * Iterating ~7k JS number[] arrays of 768 doubles per question is cache-unfriendly; a flat typed array is several
 * times faster and halves memory traffic. Vectors are L2-normalised at write time, so cosine == dot product.
 */
interface Packed { dim: number; data: Float32Array }
const packedCache = new WeakMap<readonly StoredDoc[], Packed>();

function pack(docs: readonly StoredDoc[]): Packed {
  let p = packedCache.get(docs);
  if (p) return p;
  const dim = docs.reduce((m, d) => Math.max(m, d.vector.length), 0);
  const data = new Float32Array(docs.length * dim);
  docs.forEach((d, i) => data.set(d.vector, i * dim));
  p = { dim, data };
  packedCache.set(docs, p);
  return p;
}

/** Builds the packed vector matrix ahead of the first question (startup / after a reindex). */
export function prepareSearch(docs: readonly StoredDoc[]): void { if (docs.length) pack(docs); }

export function search(
  docs: readonly StoredDoc[],
  query: readonly number[],
  topK: number,
  minScore: number,
  types?: readonly DocType[],
): SearchHit[] {
  if (!docs.length || topK <= 0) return [];
  const { dim, data } = pack(docs);
  const q = new Float32Array(dim);
  q.set(query.slice(0, dim));
  // Keep only the best topK (small sorted buffer) instead of collecting and sorting every hit.
  const best: SearchHit[] = [];
  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i] as StoredDoc;
    if (types && !types.includes(doc.type)) continue;
    let dot = 0;
    const off = i * dim;
    for (let j = 0; j < dim; j++) dot += (data[off + j] as number) * (q[j] as number);
    if (dot < minScore) continue;
    if (best.length === topK && dot <= (best[topK - 1] as SearchHit).score) continue;
    let k = best.length < topK ? best.length : topK - 1;
    while (k > 0 && (best[k - 1] as SearchHit).score < dot) { best[k] = best[k - 1] as SearchHit; k--; }
    best[k] = { doc, score: dot };
  }
  return best;
}
