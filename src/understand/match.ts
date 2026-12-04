/**
 * Step 2 of understanding, in code only: find the metrics and filters that mean what the reading says. Each condition,
 * the summary, every breakdown and the measure are compared by meaning (embeddings) with the catalog: one entry per
 * metric, per stored value of a field ("Status: QA Running", "Assigned to QA: yes"), per field, and per date field
 * ("created", "assigned": a condition that only names the date a period applies to). Nothing is matched word for
 * word: the catalog's labels, aliases and synonyms are only the text that gets embedded.
 *
 * Two more comparisons by meaning shape the candidates:
 *  - coverage: a metric close to a condition (within coverMargin of its best candidate) is offered for it even when it
 *    is not in the top few ("delivered" -> Submitted);
 *  - what is counted: the reading's "things" is compared with every metric's unit. A metric offered for a condition
 *    that counts something else ("POCs" for "POC tasks") is taken away when the condition has a filter on a metric
 *    that counts the right things (Task type: POC on Tasks).
 */
import type { Config } from '../config.js';
import { embed } from '../llm.js';
import { dimsOf, METRICS } from '../metrics/catalog.js';
import { DATE_FIELDS, DIMENSIONS } from '../metrics/dimensions.js';
import type { Dimension, DimKind } from '../metrics/types.js';
import type { Reading } from './read.js';

export interface Entry {
  kind: 'metric' | 'value' | 'field' | 'date';
  /** Metric id, field id for value / field entries, date field id for date entries. */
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
  /** For names: the name exactly as written ("Rahul Shah"), without how the person relates. */
  name?: string;
  candidates: Candidate[];
}

export interface MatchOptions {
  /** A metric within this distance of a condition's best candidate is offered for it too. */
  coverMargin?: number;
  /** Metrics whose unit is this far below the best match of "things" count something else. */
  unitMargin?: number;
}

export interface Matched {
  items: Item[];
  /** Metrics close to the whole question (the summary). */
  metrics: Candidate[];
  /** Per breakdownBy entry: fields, best first. */
  breakdown: Candidate[][];
  /** Fields close to the measure ("delay count"). */
  measure: Candidate[];
  /** Per metric id: how close its unit is to what the question counts (the reading's "things"); empty if not said. */
  units: Record<string, number>;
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

/** One entry per date field ("created", "task assigned"…): a condition that only says which date a period is on. */
function dateEntries(out: Entry[]): void {
  const labels = new Map<string, Set<string>>();
  for (const dates of Object.values(DATE_FIELDS)) {
    for (const [id, d] of Object.entries(dates)) labels.set(id, (labels.get(id) ?? new Set()).add(d.label));
  }
  for (const [id, names] of labels) {
    const all = [...names];
    out.push({ kind: 'date', id, label: `${all[0] ?? id} date`, text: `${all.join(' / ')} date: when it was ${all.join(' / ')}` });
  }
}

/** Every metric, field, fixed field value and date field, as text to embed. */
export function buildEntries(): Entry[] {
  const out: Entry[] = METRICS.map((m) => ({ kind: 'metric' as const, id: m.id, label: m.label, text: `${m.label}. ${m.aliases.join(', ')}. ${m.description}` }));
  const seen = new Set<string>();
  for (const [collection, dims] of Object.entries(DIMENSIONS)) dimEntries(collection, dims, out, seen);
  for (const m of METRICS) if (m.extraDims) dimEntries(m.collection, m.extraDims, out, seen);
  dateEntries(out);
  return out;
}

/** The units metrics count ("domains", "tasks", "QA rounds"…), each once. */
const UNITS = [...new Set(METRICS.map((m) => m.unit))];

const dot = (a: number[], b: number[]): number => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);


const PER_ITEM = 5;
/** Most metrics added to a condition by coverage. */
const MAX_COVER = 3;

export class Matcher {
  private vectors: Promise<number[][]> | undefined;
  private unitVectors: Promise<number[][]> | undefined;
  constructor(private readonly embedder: Embedder, readonly entries: Entry[] = buildEntries()) {}

  private index(): Promise<number[][]> {
    this.vectors ??= this.embedder(this.entries.map((e) => e.text), 'document');
    this.vectors.catch(() => { this.vectors = undefined; });
    return this.vectors;
  }

  private unitIndex(): Promise<number[][]> {
    this.unitVectors ??= this.embedder(UNITS, 'document');
    this.unitVectors.catch(() => { this.unitVectors = undefined; });
    return this.unitVectors;
  }

  private scored(q: number[], all: number[][], keep: (e: Entry) => boolean): Candidate[] {
    return this.entries.map((entry, i) => ({ entry, score: dot(q, all[i] ?? []) }))
      .filter((c) => keep(c.entry))
      .sort((a, b) => b.score - a.score);
  }

  private rank(q: number[], all: number[][], keep: (e: Entry) => boolean, max: number): Candidate[] {
    return this.scored(q, all, keep).slice(0, max);
  }

  async match(reading: Reading, opts: MatchOptions = {}): Promise<Matched> {
    const all = await this.index();
    const conds = reading.conditions;
    const people = reading.names.filter((n) => n.kind === 'person');
    const things = reading.things.trim();
    const queries = [
      reading.summary || reading.things || 'count',
      ...conds.map((c) => c.meaning),
      ...people.map((p) => p.as || 'developer'),
      ...reading.breakdownBy,
      ...(reading.measure.of ? [reading.measure.of] : []),
      ...(things ? [things] : []),
    ];
    const vecs = await this.embedder(queries, 'query');
    let k = 1; // vecs[0] is the summary
    const next = (): number[] => vecs[k++] ?? [];

    // Date entries are offered only when the question has a period: then "created" says which date it is on.
    const t = reading.time;
    const timed = Boolean(t.period || t.from || t.to || t.perEach);
    const condVecs = conds.map(() => next());
    const personVecs = people.map(() => next());
    const breakdownVecs = reading.breakdownBy.map(() => next());
    const measureVec = reading.measure.of ? next() : undefined;

    // What the question counts: metrics whose unit is close to the reading's "things".
    const units: Record<string, number> = {};
    if (things) {
      const q = next();
      const uv = await this.unitIndex();
      const byUnit = new Map(UNITS.map((u, i) => [u, dot(q, uv[i] ?? [])]));
      for (const m of METRICS) units[m.id] = byUnit.get(m.unit) ?? 0;
    }
    const relevant = opts.unitMargin !== undefined && things ? relevance(units, opts.unitMargin) : undefined;

    const metrics = this.rank(vecs[0] ?? [], all, (e) => e.kind === 'metric', 6);
    const items: Item[] = [];
    conds.forEach((c, i) => {
      const ranked = this.scored(condVecs[i] ?? [], all, (e) => (e.kind === 'date' ? timed : e.kind !== 'field' || Boolean(e.open)));
      const candidates = conditionCandidates(ranked, relevant, opts.coverMargin ?? 0);
      // The condition is the date word the reading already named ("completed" with which: completed): the period
      // covers it, so it is not offered to pick, where a metric named like it ("completed after target") would win.
      if (t.which && candidates.some((cd) => cd.entry.kind === 'date' && cd.entry.id === t.which)) return;
      items.push({ n: items.length + 1, source: 'condition', text: c.meaning, negated: c.negated, candidates });
    });
    for (const p of people) {
      items.push({
        n: items.length + 1, source: 'name', nameKind: 'person', name: p.text, negated: false, text: p.as ? `${p.text} (${p.as})` : p.text,
        candidates: personCandidates(this.scored(personVecs[people.indexOf(p)] ?? [], all, (e) => e.kind === 'field' && e.dimKind === 'user'), relevant),
      });
    }
    for (const n of reading.names.filter((x) => x.kind !== 'person')) {
      const project = this.entries.find((e) => e.kind === 'field' && e.dimKind === 'task');
      items.push({
        n: items.length + 1, source: 'name', nameKind: n.kind, name: n.text, negated: false, text: n.text,
        candidates: n.kind === 'project' && project ? [{ entry: project, score: 1 }] : [],
      });
    }
    const breakdown = breakdownVecs.map((v) => this.rank(v, all, (e) => e.kind === 'field', 12));
    const measure = measureVec ? this.rank(measureVec, all, (e) => e.kind === 'field' && e.dimKind === 'number', 8) : [];
    return { items, metrics, breakdown, measure, units };
  }
}

/** Which entries belong to metrics that count what the question counts (the "right" metrics). */
export interface Relevance { metric: (id: string) => boolean; entry: (e: Entry) => boolean }

export function relevance(units: Record<string, number>, margin: number): Relevance | undefined {
  const best = Math.max(0, ...Object.values(units));
  const right = METRICS.filter((m) => (units[m.id] ?? 0) >= best - margin);
  if (!right.length || right.length === METRICS.length) return undefined;
  const ids = new Set(right.map((m) => m.id));
  const fields = new Set(right.flatMap((m) => Object.keys(dimsOf(m))));
  const dates = new Set(right.flatMap((m) => Object.keys(DATE_FIELDS[m.collection])));
  return {
    metric: (id) => ids.has(id),
    entry: (e) => (e.kind === 'metric' ? ids.has(e.id) : e.kind === 'date' ? dates.has(e.id) : fields.has(e.id)),
  };
}

/**
 * A person's candidates: how they relate ("developer", "submitted by") is ranked by meaning, but a relation can be said
 * many ways, so when what the question counts is known every person field of those metrics is offered (a handful),
 * closest first; otherwise the closest few of all.
 */
export function personCandidates(ranked: Candidate[], relevant: Relevance | undefined): Candidate[] {
  if (!relevant) return ranked.slice(0, 4);
  const inside = ranked.filter((c) => relevant.entry(c.entry));
  return inside.length ? inside.slice(0, 10) : ranked.slice(0, 4);
}

/**
 * A condition's candidates, from all entries ranked by meaning:
 *  - with what the question counts known, only entries of the metrics that count it ("POC tasks": Task type: POC,
 *    not the POCs metric), plus a metric that counts something else only when it is clearly closer than all of them
 *    ("tasks under development" still finds Under Development, a domain status);
 *  - the closest few, then any metric within coverMargin of the best ("delivered" -> Submitted).
 */
export function conditionCandidates(ranked: Candidate[], relevant: Relevance | undefined, cover: number): Candidate[] {
  let pool = ranked;
  if (relevant) {
    const inside = ranked.filter((c) => relevant.entry(c.entry));
    const bestInside = inside[0]?.score ?? 0;
    const clearlyCloser = ranked.filter((c) => c.entry.kind === 'metric' && !relevant.metric(c.entry.id) && c.score > bestInside + cover).slice(0, 2);
    pool = [...clearlyCloser, ...inside].sort((a, b) => b.score - a.score);
  }
  const top = pool.slice(0, PER_ITEM);
  const best = top[0]?.score ?? 0;
  const extra = cover > 0 ? pool.filter((x) => x.entry.kind === 'metric' && x.score >= best - cover && !top.includes(x)).slice(0, MAX_COVER) : [];
  return [...top, ...extra];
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
