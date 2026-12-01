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

/** Vectors are L2-normalised at write time, so cosine similarity == dot product. */
export function search(
  docs: readonly StoredDoc[],
  query: readonly number[],
  topK: number,
  minScore: number,
  types?: readonly DocType[],
): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const doc of docs) {
    if (types && !types.includes(doc.type)) continue;
    let dot = 0;
    const v = doc.vector;
    const n = Math.min(v.length, query.length);
    for (let i = 0; i < n; i++) dot += (v[i] as number) * (query[i] as number);
    if (dot >= minScore) hits.push({ doc, score: dot });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, topK);
}
