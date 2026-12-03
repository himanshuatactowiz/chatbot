/**
 * Deterministic hints from real database values:
 *   - people names (from users)
 *   - project codes (from tasks)
 *   - exact stored enum values that appear in the question (from the scanned schema)
 *   - websites (domain records) written as a URL or host name, compared without protocol / www / trailing slash
 *
 * Given to the planner model as hints only — no synonym lists, no phrase rules, no forced retries.
 */
import type { CollectionName } from '../db/projections.js';
import type { QueryEngine } from './engine.js';

export interface Mention {
  collection: CollectionName;
  path: string;
  value: string;
  text: string;
  start: number;
  end: number;
}

export interface PersonMention {
  text: string;
  names: string[];
  start: number;
  end: number;
}

/** A website in the question that is a stored domain record (or the start of several, e.g. a bare host name). */
export interface SiteMention {
  text: string;
  /** Stored domain names (trimmed), at most a few. */
  names: string[];
  /** Project codes of those domains' tasks. */
  tasks: string[];
}

export interface Extracted {
  question: string;
  mentions: Mention[];
  people: PersonMention[];
  codes: string[];
  sites: SiteMention[];
}

/** Something shaped like a URL or host name: "https://www.x.com/a/b", "x.co.za". */
const URLISH = /(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s"'<>]*)?/gi;

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Matches the stored value as whole words (allowing spaces/hyphens to vary). */
const valueRe = (v: string): RegExp =>
  new RegExp(`(?<![a-z0-9&])${v.trim().split(/[\s-]+/).map(reEscape).join('[\\s-]+')}(?![a-z0-9&])`, 'gi');

interface VocabEntry {
  value: string;
  re: RegExp;
  targets: { collection: CollectionName; path: string }[];
}

export class Extractor {
  private vocabCache: VocabEntry[] | undefined;
  private peopleCache: { name: string; tokens: string[] }[] | undefined;
  private codesCache: Set<string> | undefined;

  constructor(private readonly engine: QueryEngine) {}

  clear(): void {
    this.vocabCache = undefined;
    this.peopleCache = undefined;
    this.codesCache = undefined;
  }

  private async vocab(): Promise<VocabEntry[]> {
    if (this.vocabCache) return this.vocabCache;
    const schema = await this.engine.getSchema();
    const byVal = new Map<string, VocabEntry>();

    for (const [coll, colDef] of Object.entries(schema.collections)) {
      for (const field of Object.values(colDef.fields)) {
        if (!field.distinctValues?.length) continue;
        for (const v of field.distinctValues) {
          const key = v.trim().toLowerCase();
          if (key.length < 2) continue;
          const entry = byVal.get(key) ?? { value: v, re: valueRe(v), targets: [] };
          if (!entry.targets.some((t) => t.collection === coll && t.path === field.path)) {
            entry.targets.push({ collection: coll as CollectionName, path: field.path });
          }
          byVal.set(key, entry);
        }
      }
    }

    this.vocabCache = [...byVal.values()].sort((a, b) => b.value.length - a.value.length);
    return this.vocabCache;
  }

  private async people(): Promise<{ name: string; tokens: string[] }[]> {
    if (!this.peopleCache) {
      this.peopleCache = (await this.engine.users()).map((u) => ({
        name: u.name,
        tokens: u.name.toLowerCase().split(/\s+/).filter(Boolean),
      }));
    }
    return this.peopleCache;
  }

  private async codesSet(): Promise<Set<string>> {
    if (!this.codesCache) {
      const list = await this.engine.projectCodes();
      this.codesCache = new Set(list.map((c) => c.toUpperCase()));
    }
    return this.codesCache;
  }

  async extract(question: string): Promise<Extracted> {
    const q = question.replace(/[’‘]/g, "'").replace(/[“”]/g, '"');
    const taken: [number, number][] = [];
    const free = (s: number, e: number): boolean => taken.every(([a, b]) => e <= a || s >= b);
    const take = (s: number, e: number): void => { taken.push([s, e]); };

    // 0. Websites (verified against real domains.name values). A trailing "--give …" glued to a URL is tolerated:
    //    the longest stored site that the written text starts with wins; a bare host matches all its pages.
    const sites: SiteMention[] = [];
    for (const m of q.matchAll(URLISH)) {
      const hits = await this.engine.findSites(m[0]);
      if (!hits.length) continue;
      sites.push({ text: m[0], names: [...new Set(hits.map((h) => h.name.trim()))].slice(0, 5), tasks: [...new Set(hits.map((h) => h.task))].slice(0, 5) });
      take(m.index, m.index + m[0].length);
    }

    // 1. Project codes (verified against real tasks.projectCode values)
    const realCodes = await this.codesSet();
    const codes: string[] = [];
    for (const m of q.matchAll(/\b([A-Za-z]{2,5})[\s-]?(\d{1,5})\b/g)) {
      const normalized = `${(m[1] as string).toUpperCase()}-${m[2] as string}`;
      if (realCodes.has(normalized)) {
        if (!codes.includes(normalized)) codes.push(normalized);
        take(m.index, m.index + m[0].length);
      }
    }

    // 2. People (full names first, then single first/last-name words belonging to a user)
    const people: PersonMention[] = [];
    const users = await this.people();
    const words = [...q.matchAll(/[A-Za-z][A-Za-z.'-]*/g)];
    for (let i = 0; i < words.length; i++) {
      const w = words[i] as RegExpMatchArray;
      const s = w.index as number;
      const lw = w[0].toLowerCase();
      if (!free(s, s + w[0].length) || lw.length < 3) continue;
      const next = words[i + 1];
      const pair = next ? `${lw} ${next[0].toLowerCase()}` : undefined;
      const full = pair ? users.filter((u) => u.tokens.join(' ').includes(pair)) : [];
      if (full.length && next) {
        const e = (next.index as number) + next[0].length;
        people.push({ text: q.slice(s, e), names: full.map((u) => u.name), start: s, end: e });
        take(s, e);
        i++;
        continue;
      }
      const single = users.filter((u) => u.tokens.includes(lw));
      if (single.length && (/^[A-Z]/.test(w[0]) || /\b(for|of|by|to|under|with|assigned)\s*$/i.test(q.slice(0, s)))) {
        people.push({ text: w[0], names: single.map((u) => u.name), start: s, end: s + w[0].length });
        take(s, s + w[0].length);
      }
    }

    // 3. Exact stored values from the scanned schema
    const mentions: Mention[] = [];
    for (const entry of await this.vocab()) {
      for (const m of q.matchAll(entry.re)) {
        const s = m.index;
        const e = s + m[0].length;
        if (!free(s, e)) continue;
        take(s, e);
        for (const t of entry.targets) {
          mentions.push({ collection: t.collection, path: t.path, value: entry.value, text: m[0], start: s, end: e });
        }
      }
    }

    return { question: q, mentions, people, codes, sites };
  }
}
