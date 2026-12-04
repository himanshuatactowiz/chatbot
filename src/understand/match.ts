/**
 * Step 2 of understanding, in code only: find the metrics and filters that mean what the reading says. Each condition,
 * the summary, every breakdown and the measure are compared by meaning (embeddings) with the catalog: one entry per
 * metric, per stored value of a field ("Status: QA Running", "Assigned to QA: yes"), and per field. Nothing is
 * matched word for word: the catalog's labels, aliases and synonyms are only the text that gets embedded.
 */
import type { Config } from '../config.js';
import { embed } from '../llm.js';
import { METRICS } from '../metrics/catalog.js';
import { DIMENSIONS } from '../metrics/dimensions.js';
import type { Dimension, DimKind } from '../metrics/types.js';
import type { Reading } from './read.js';

export interface Entry {
  kind: 'metric' | 'value' | 'field';
  /** Metric id, or field id for value / field entries. */
  id: string;
  /** The stored value, for value entries. */
  value?: string;
  label: string;
  dimKind?: DimKind;
  /** A field whose value is written by the user (a number, a date, or text with no fixed list): "region India". */
  open?: boolean;
  text: string;
}

export interface Candidate { entry: Entry; score: number }

/** One thing the user said that the form must account for: a condition or a name. Numbered from 1. */
export interface Item {
  n: number;
  source: 'condition' | 'name';
  text: string;
  negated: boolean;
  /** For names: person | project | website | poc | annotation. */
  nameKind?: Reading['names'][number]['kind'];
  candidates: Candidate[];
}

export interface Matched {
  items: Item[];
  /** Metrics close to the whole question (the summary). */
  metrics: Candidate[];
  /** Per breakdownBy entry: fields, best first. */
  breakdown: Candidate[][];
  /** Fields close to the measure ("delay count"). */
  measure: Candidate[];
}

export type Embedder = (texts: string[], kind: 'document' | 'query') => Promise<number[][]>;

const statusOfMetric = new Set(METRICS.flatMap((m) => m.stages.flatMap((s) => {
  const match = (s as { $match?: Record<string, unknown> }).$match;
  return match && typeof match['status'] === 'string' ? [`${m.collection}:${match['status']}`] : [];
})));

function dimEntries(collection: string, dims: Record<string, Dimension>, out: Entry[], seen: Set<string>): void {
  for (const [id, d] of Object.entries(dims)) {
    const fieldKey = `field:${id}:${d.label}`;
    if (!seen.has(fieldKey)) {
      seen.add(fieldKey);
      const open = d.kind === 'number' || d.kind === 'date' || (d.kind === 'enum' && !d.values);
      out.push({ kind: 'field', id, label: d.label, dimKind: d.kind, ...(open ? { open } : {}), text: `${d.label}. ${d.hint ?? ''} ${d.rule ?? ''}`.trim() });
    }
    const values: string[] = d.kind === 'bool' ? (d.synonyms || d.rule ? ['yes'] : []) : [...(d.values ?? [])];
    for (const v of values) {
      // A status that has its own metric is found through the metric ("QA Running" -> qa_running).
      if (id === 'status' && statusOfMetric.has(`${collection}:${v}`)) continue;
      const key = `value:${id}:${v}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const words = d.synonyms?.[v] ?? [];
      const text = d.kind === 'bool'
        ? `${d.label}. ${words.join(', ')}. ${d.rule ?? d.hint ?? ''}`
        : `${d.label} ${v}. ${words.join(', ')}`;
      out.push({ kind: 'value', id, value: v, label: d.kind === 'bool' ? `${d.label}: yes` : `${d.label}: ${v}`, dimKind: d.kind, text: text.trim() });
    }
  }
}

/** Every metric, field and fixed field value, as text to embed. */
export function buildEntries(): Entry[] {
  const out: Entry[] = METRICS.map((m) => ({ kind: 'metric' as const, id: m.id, label: m.label, text: `${m.label}. ${m.aliases.join(', ')}. ${m.description}` }));
  const seen = new Set<string>();
  for (const [collection, dims] of Object.entries(DIMENSIONS)) dimEntries(collection, dims, out, seen);
  for (const m of METRICS) if (m.extraDims) dimEntries(m.collection, m.extraDims, out, seen);
  return out;
}

const dot = (a: number[], b: number[]): number => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);

const PER_ITEM = 5;

export class Matcher {
  private vectors: Promise<number[][]> | undefined;
  constructor(private readonly embedder: Embedder, readonly entries: Entry[] = buildEntries()) {}

  private index(): Promise<number[][]> {
    this.vectors ??= this.embedder(this.entries.map((e) => e.text), 'document');
    this.vectors.catch(() => { this.vectors = undefined; });
    return this.vectors;
  }

  private rank(q: number[], all: number[][], keep: (e: Entry) => boolean, max: number): Candidate[] {
    return this.entries.map((entry, i) => ({ entry, score: dot(q, all[i] ?? []) }))
      .filter((c) => keep(c.entry))
      .sort((a, b) => b.score - a.score)
      .slice(0, max);
  }

  async match(reading: Reading): Promise<Matched> {
    const all = await this.index();
    const conds = reading.conditions;
    const people = reading.names.filter((n) => n.kind === 'person');
    const queries = [
      reading.summary || reading.things || 'count',
      ...conds.map((c) => c.meaning),
      ...people.map((p) => p.as || 'developer'),
      ...reading.breakdownBy,
      ...(reading.measure.of ? [reading.measure.of] : []),
    ];
    const vecs = await this.embedder(queries, 'query');
    let k = 0;
    const next = (): number[] => vecs[k++] ?? [];

    const metrics = this.rank(next(), all, (e) => e.kind === 'metric', 6);
    const items: Item[] = [];
    for (const c of conds) {
      items.push({ n: items.length + 1, source: 'condition', text: c.meaning, negated: c.negated, candidates: this.rank(next(), all, (e) => e.kind !== 'field' || Boolean(e.open), PER_ITEM) });
    }
    for (const p of people) {
      items.push({
        n: items.length + 1, source: 'name', nameKind: 'person', negated: false, text: p.as ? `${p.text} (${p.as})` : p.text,
        candidates: this.rank(next(), all, (e) => e.kind === 'field' && e.dimKind === 'user', 4),
      });
    }
    for (const n of reading.names.filter((x) => x.kind !== 'person')) {
      const project = this.entries.find((e) => e.kind === 'field' && e.dimKind === 'task');
      items.push({
        n: items.length + 1, source: 'name', nameKind: n.kind, negated: false, text: n.text,
        candidates: n.kind === 'project' && project ? [{ entry: project, score: 1 }] : [],
      });
    }
    const breakdown = reading.breakdownBy.map(() => this.rank(next(), all, (e) => e.kind === 'field', 12));
    const measure = reading.measure.of ? this.rank(next(), all, (e) => e.kind === 'field' && e.dimKind === 'number', 8) : [];
    return { items, metrics, breakdown, measure };
  }
}

let shared: { key: string; matcher: Matcher } | undefined;

/** The process-wide matcher for the configured embedding model (the catalog is embedded once). */
export function matcherFor(cfg: Config): Matcher {
  const key = `${cfg.baseUrl}|${cfg.embedModel}`;
  if (!shared || shared.key !== key) shared = { key, matcher: new Matcher((texts, kind) => embed(cfg, texts, kind)) };
  return shared.matcher;
}

/** Items no candidate comes close to (below minScore): the bot asks about them before guessing. */
export const unmatched = (m: Matched, minScore: number): Item[] =>
  m.items.filter((i) => i.source === 'condition' && !i.candidates.some((c) => c.score >= minScore));
