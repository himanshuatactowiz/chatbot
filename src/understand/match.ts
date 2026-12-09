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
 *
 * A condition is compared twice, as the reading phrased it and in the user's own words ("said"), and keeps the closer
 * of the two: a reading that renamed what the user said ("awaiting QA check" -> "ReviewPending") cannot hide the entry
 * the user meant. Word overlap (BM25 over the same entry text) is added to the similarity with a small weight
 * (lexicalWeight), so a value the user names literally ("operations" -> Department: Operations) is not outranked by
 * one that only sounds alike.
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
  /** For conditions: the user's own words, when the reading phrased them differently. */
  said?: string;
  candidates: Candidate[];
}

export interface MatchOptions {
  /** A metric within this distance of a condition's best candidate is offered for it too. */
  coverMargin?: number;
  /** Metrics whose unit is this far below the best match of "things" count something else. */
  unitMargin?: number;
  /** Weight of word overlap (BM25, 0..1 per query) added to the embedding similarity. */
  lexicalWeight?: number;
  /**
   * A breakdown question whose reading names no field: the field closest to a phrase of the summary becomes the
   * breakdown when it scores at least this; otherwise the closest fields are offered to ask with. 0 = off.
   */
  breakdownMinScore?: number;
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
  /** Per metric id: how close it is to the whole question (the summary), for every metric. */
  summaryScores?: Record<string, number>;
  /** Conditions that only named the date the period is on ("completed" with which: completed): not items. */
  absorbed?: string[];
  /** A breakdown question that named no field: the phrase of the summary the breakdown was found from, and its score. */
  inferredBreakdown?: { phrase: string; field: string; score: number };
  /** A breakdown question that named no field, and no field was close enough: the closest fields, to ask with. */
  breakdownOptions?: Candidate[];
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

/** Words of a text for word overlap: lower case, letters and digits, a plural "s" dropped. No word lists. */
export function tokens(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9&]+/).filter(Boolean).map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}

/** BM25 over the entries' text: how much of a query's wording an entry contains, rare words weighing more. */
export class Lexical {
  private readonly docs: Map<string, number>[];
  private readonly lengths: number[];
  private readonly avg: number;
  private readonly idf = new Map<string, number>();
  constructor(texts: readonly string[], private readonly k1 = 1.2, private readonly b = 0.75) {
    this.docs = texts.map((t) => { const m = new Map<string, number>(); for (const w of tokens(t)) m.set(w, (m.get(w) ?? 0) + 1); return m; });
    this.lengths = this.docs.map((d) => [...d.values()].reduce((a, x) => a + x, 0));
    this.avg = this.lengths.reduce((a, x) => a + x, 0) / Math.max(1, this.lengths.length);
    const df = new Map<string, number>();
    for (const d of this.docs) for (const w of d.keys()) df.set(w, (df.get(w) ?? 0) + 1);
    const n = this.docs.length;
    for (const [w, f] of df) this.idf.set(w, Math.log(1 + (n - f + 0.5) / (f + 0.5)));
  }

  /** Per entry, its BM25 score for the query divided by the best entry's (0..1); all zeros when no word is shared. */
  scores(query: string): number[] {
    const q = [...new Set(tokens(query))];
    const raw = this.docs.map((d, i) => q.reduce((sum, w) => {
      const f = d.get(w) ?? 0;
      if (!f) return sum;
      const len = this.lengths[i] ?? 0;
      return sum + (this.idf.get(w) ?? 0) * ((f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + this.b * (len / (this.avg || 1)))));
    }, 0));
    const best = Math.max(0, ...raw);
    return best > 0 ? raw.map((x) => x / best) : raw;
  }
}


const PER_ITEM = 5;
/** Most metrics added to a condition by coverage. */
const MAX_COVER = 3;

export class Matcher {
  private vectors: Promise<number[][]> | undefined;
  private unitVectors: Promise<number[][]> | undefined;
  private readonly lexical: Lexical;
  constructor(private readonly embedder: Embedder, readonly entries: Entry[] = buildEntries()) {
    this.lexical = new Lexical(entries.map((e) => e.text));
  }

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

  /**
   * Entries by closeness to a query: the best embedding similarity over the query's phrasings (`qs`), plus
   * `weight` × word overlap with `words` (the same phrasings as text).
   */
  private scored(qs: number[] | number[][], all: number[][], keep: (e: Entry) => boolean, words = '', weight = 0): Candidate[] {
    const vecs = (Array.isArray(qs[0]) ? qs : [qs]) as number[][];
    const lex = weight > 0 && words.trim() ? this.lexical.scores(words) : undefined;
    return this.entries.map((entry, i) => ({
      entry,
      score: Math.max(...vecs.map((q) => dot(q, all[i] ?? []))) + (lex ? weight * (lex[i] ?? 0) : 0),
    }))
      .filter((c) => keep(c.entry))
      .sort((a, b) => b.score - a.score);
  }

  private rank(q: number[], all: number[][], keep: (e: Entry) => boolean, max: number, words = '', weight = 0): Candidate[] {
    return this.scored(q, all, keep, words, weight).slice(0, max);
  }

  async match(reading: Reading, opts: MatchOptions = {}): Promise<Matched> {
    const all = await this.index();
    const conds = reading.conditions;
    const people = reading.names.filter((n) => n.kind === 'person');
    const things = reading.things.trim();
    const lw = opts.lexicalWeight ?? 0;
    // The user's own words for a condition, when the reading phrased them differently (compared too).
    const saids = conds.map((c) => (c.said.trim() && c.said.trim().toLowerCase() !== c.meaning.trim().toLowerCase() ? c.said.trim() : ''));
    const queries = [
      reading.summary || reading.things || 'count',
      ...conds.map((c) => c.meaning),
      ...saids.filter(Boolean),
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
    const saidVecs = saids.map((x) => (x ? next() : undefined));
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

    const summaryText = reading.summary || reading.things || '';
    const allMetrics = this.scored(vecs[0] ?? [], all, (e) => e.kind === 'metric', summaryText, lw);
    const metrics = allMetrics.slice(0, 6);
    const summaryScores = Object.fromEntries(allMetrics.map((c) => [c.entry.id, c.score]));
    const items: Item[] = [];
    const absorbed: string[] = [];
    conds.forEach((c, i) => {
      const said = saids[i] ?? '';
      const phrasings = [condVecs[i] ?? [], ...(said ? [saidVecs[i] ?? []] : [])];
      const ranked = this.scored(phrasings, all, (e) => (e.kind === 'date' ? timed : e.kind !== 'field' || Boolean(e.open)), `${c.meaning} ${said}`, lw);
      const candidates = conditionCandidates(ranked, relevant, opts.coverMargin ?? 0);
      // The condition is the date word the reading already named ("completed" with which: completed): the period
      // covers it, so it is not offered to pick, where a metric named like it ("completed after target") would win.
      if (t.which && candidates.some((cd) => cd.entry.kind === 'date' && cd.entry.id === t.which)) { absorbed.push(c.meaning); return; }
      items.push({ n: items.length + 1, source: 'condition', text: c.meaning, negated: c.negated, candidates, ...(said ? { said } : {}) });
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
    const breakdown = breakdownVecs.map((v, i) => this.rank(v, all, (e) => e.kind === 'field', 12, reading.breakdownBy[i] ?? '', lw));
    const measure = measureVec ? this.rank(measureVec, all, (e) => e.kind === 'field' && e.dimKind === 'number', 8) : [];
    const out: Matched = { items, metrics, breakdown, measure, units, summaryScores, absorbed };
    if (reading.action === 'breakdown' && !reading.breakdownBy.length && !t.perEach && opts.breakdownMinScore) {
      await this.inferBreakdown(reading, all, opts.breakdownMinScore, out);
    }
    return out;
  }

  /**
   * The reading says "breakdown" but names no field: compare each short phrase of the summary (1 to 3 words) with
   * the fields, leaving out phrases made only of words the reading already placed (what is counted, its conditions,
   * names, the action). The closest field becomes the breakdown when it is close enough, else the closest fields are
   * offered to ask with.
   */
  private async inferBreakdown(reading: Reading, all: number[][], minScore: number, out: Matched): Promise<void> {
    const placed = new Set(tokens([reading.things, reading.action, ...reading.conditions.flatMap((c) => [c.meaning, c.said]), ...reading.names.map((n) => n.text)].join(' ')));
    const w = (reading.summary || '').split(/[^\p{L}\p{N}&-]+/u).filter(Boolean);
    const phrases = [...new Set(w.flatMap((_, i) => [1, 2, 3].map((n) => w.slice(i, i + n)).filter((g, j) => g.length === j + 1))
      .filter((g) => tokens(g.join(' ')).some((x) => !placed.has(x))).map((g) => g.join(' ')))];
    if (!phrases.length) return;
    const vecs = await this.embedder(phrases, 'query');
    let best: { phrase: string; ranked: Candidate[] } | undefined;
    phrases.forEach((phrase, i) => {
      const ranked = this.rank(vecs[i] ?? [], all, (e) => e.kind === 'field' && e.dimKind !== 'bool', 12);
      if (ranked[0] && (!best || ranked[0].score > (best.ranked[0]?.score ?? 0))) best = { phrase, ranked };
    });
    const top = best?.ranked[0];
    if (!best || !top) return;
    if (top.score >= minScore) {
      out.breakdown = [best.ranked];
      out.inferredBreakdown = { phrase: best.phrase, field: top.entry.id, score: top.score };
    } else {
      out.breakdownOptions = best.ranked.slice(0, 4);
    }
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

/** The base metric (Metric.base) of what the question counts: the unit closest to the reading's "things". */
export function baseFor(m: Matched): string | undefined {
  let best: { unit: string; score: number } | undefined;
  for (const metric of METRICS) {
    const score = m.units[metric.id];
    if (score !== undefined && (!best || score > best.score)) best = { unit: metric.unit, score };
  }
  return best ? METRICS.find((x) => x.base && x.unit === best.unit)?.id : undefined;
}

/** Items no candidate comes close to (below minScore): the bot asks about them before guessing. */
export const unmatched = (m: Matched, minScore: number): Item[] =>
  m.items.filter((i) => i.source === 'condition' && !i.candidates.some((c) => c.score >= minScore));
