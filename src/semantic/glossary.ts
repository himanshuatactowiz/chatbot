/**
 * Business terms as the TMS dashboard defines them, kept as data in config/glossary.json (no rules in code).
 *
 * The planner writes a term as a pipeline stage, {"$term": "currently in delay"}, and expandTerms() puts the
 * term's stored stages in its place before validation, so the model never re-types (or re-invents) a dashboard rule.
 * {"$match": {"$term": "x", ...other conditions}} works too. For each question the planner is shown the terms that
 * fit it: the ones whose name or alias appears in the question, plus the closest by embedding similarity.
 * Editing the file takes effect on the next question (it is re-read when its modification time changes).
 */
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Document } from 'mongodb';
import { z } from 'zod';
import { ToolInputError } from '../analytics/engine.js';
import type { ModelConfig } from '../config/schema.js';
import { embedDocuments, embedQuery } from '../llm/ollama.js';

export const GLOSSARY_PATH = resolve(process.cwd(), 'config', 'glossary.json');

const TermSchema = z.object({
  term: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  collection: z.string(),
  meaning: z.string(),
  source: z.string().default(''),
  /** Pipeline stages that replace {"$term": …}. Without stages the term is guidance only (shown, not expandable). */
  stages: z.array(z.record(z.string(), z.unknown())).optional(),
});
export type Term = z.infer<typeof TermSchema>;

/** Lower case, words only: "QA-Pending?" -> "qa pending". */
export const normalize = (s: string): string => ` ${s.toLowerCase().replace(/[^a-z0-9&]+/g, ' ').trim()} `;

const isObj = (v: unknown): v is Document => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);

export class Glossary {
  private cache: { mtime: number; terms: Term[] } | undefined;
  private vectors: { mtime: number; model: string; vecs: number[][] } | undefined;

  constructor(private readonly path = GLOSSARY_PATH) {}

  /** Valid terms from disk; an invalid entry is skipped (and logged) so one bad edit can't break the bot. */
  terms(): Term[] {
    let mtime = 0;
    try { mtime = statSync(this.path).mtimeMs; } catch { return []; }
    if (this.cache?.mtime === mtime) return this.cache.terms;
    let raw: { terms?: unknown[] } = {};
    try { raw = JSON.parse(readFileSync(this.path, 'utf8')) as { terms?: unknown[] }; } catch (e) {
      console.error(`glossary: ${this.path} is not valid JSON:`, e instanceof Error ? e.message : e);
    }
    const terms = (raw.terms ?? []).flatMap((t, i) => {
      const p = TermSchema.safeParse(t);
      if (!p.success) console.error(`glossary: entry ${i + 1} skipped: ${z.prettifyError(p.error)}`);
      return p.success ? [p.data] : [];
    });
    this.cache = { mtime, terms };
    return terms;
  }

  /** The term with this name or alias (case and punctuation ignored). */
  find(name: string): Term | undefined {
    const n = normalize(name);
    const all = this.terms();
    return all.find((t) => normalize(t.term) === n) ?? all.find((t) => t.aliases.some((a) => normalize(a) === n));
  }

  /** Terms whose name or one of its aliases appears in the text, longest phrase first ("currently in delay" before "delay"). */
  mentioned(text: string): Term[] {
    const q = normalize(text);
    const hits: { t: Term; len: number }[] = [];
    for (const t of this.terms()) {
      const phrases = [t.term, ...t.aliases].map(normalize).filter((p) => p.trim() && q.includes(p));
      if (phrases.length) hits.push({ t, len: Math.max(...phrases.map((p) => p.length)) });
    }
    return hits.sort((a, b) => b.len - a.len).map((h) => h.t);
  }

  /** Terms for the planner: the ones named in the question, then the closest by meaning (best effort). */
  async relevant(cfg: ModelConfig, question: string, k = 4): Promise<Term[]> {
    const out = this.mentioned(question);
    if (out.length < k) {
      try {
        for (const t of await this.similar(cfg, question, k)) if (!out.includes(t)) out.push(t);
      } catch { /* embeddings unavailable: the named terms are enough */ }
    }
    return out.slice(0, k);
  }

  private async similar(cfg: ModelConfig, question: string, k: number): Promise<Term[]> {
    const terms = this.terms();
    if (!terms.length) return [];
    const mtime = this.cache?.mtime ?? 0;
    if (!this.vectors || this.vectors.mtime !== mtime || this.vectors.model !== cfg.embedModel) {
      const vecs = await embedDocuments(cfg, terms.map((t) => `${t.term} (${t.aliases.join(', ')}): ${t.meaning}`));
      this.vectors = { mtime, model: cfg.embedModel, vecs };
    }
    const q = await embedQuery(cfg, question);
    const vecs = this.vectors.vecs;
    return terms.map((t, i) => ({ t, s: dot(vecs[i] ?? [], q) })).sort((a, b) => b.s - a.s).slice(0, k).map((x) => x.t);
  }

  /** Close names for an unknown term (shown in the repair message). */
  suggest(name: string): string[] {
    const want = new Set(normalize(name).trim().split(' '));
    return this.terms()
      .map((t) => ({ t: t.term, s: [t.term, ...t.aliases].reduce((n, p) => Math.max(n, normalize(p).trim().split(' ').filter((w) => want.has(w)).length), 0) }))
      .filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 5).map((x) => x.t);
  }

  /** How a term is shown to the planner. */
  static describe(t: Term): string {
    const use = t.stages ? `use {"$term": "${t.term}"} on ${t.collection}` : `guidance for ${t.collection}`;
    return `- "${t.term}"${t.aliases.length ? ` (also: ${t.aliases.slice(0, 6).join(', ')})` : ''}: ${t.meaning} [${use}]`;
  }

  /**
   * Replaces {"$term": name} stages (and {"$match": {"$term": name, …}}) with the term's stored stages, also inside
   * $lookup / $facet sub-pipelines. Errors say how to fix the plan (unknown name, wrong collection, guidance-only term).
   */
  expandTerms(pipeline: unknown, coll: string, notes: string[]): unknown {
    if (!Array.isArray(pipeline)) return pipeline;
    const out: unknown[] = [];
    for (const stage of pipeline) {
      if (!isObj(stage)) { out.push(stage); continue; }
      const [op] = Object.keys(stage);
      const body = op ? stage[op] : undefined;
      if (op === '$term') { out.push(...this.stagesOf(body, coll, notes)); continue; }
      if (op === '$match' && isObj(body) && '$term' in body) {
        const { $term: name, ...rest } = body;
        out.push(...this.stagesOf(name, coll, notes));
        if (Object.keys(rest).length) out.push({ $match: rest });
        continue;
      }
      if (op === '$lookup' && isObj(body) && Array.isArray(body['pipeline'])) {
        out.push({ $lookup: { ...body, pipeline: this.expandTerms(body['pipeline'], String(body['from']), notes) } });
        continue;
      }
      if (op === '$facet' && isObj(body)) {
        out.push({ $facet: Object.fromEntries(Object.entries(body).map(([k, sub]) => [k, this.expandTerms(sub, coll, notes)])) });
        continue;
      }
      out.push(stage);
    }
    if (JSON.stringify(out).includes('"$term"')) {
      throw new ToolInputError('"$term" is a pipeline stage of its own: {"$term": "<term>"} (or inside $match: {"$match": {"$term": "<term>", ...}}), not part of an expression.');
    }
    return out;
  }

  private stagesOf(name: unknown, coll: string, notes: string[]): Document[] {
    if (typeof name !== 'string' || !name.trim()) throw new ToolInputError('$term takes the name of one defined term as text, e.g. {"$term": "currently in delay"}.');
    const t = this.find(name);
    if (!t) {
      const close = this.suggest(name);
      throw new ToolInputError(`"${name}" is not a defined term.${close.length ? ` Defined terms close to it: ${close.join(', ')}.` : ''} If none fits, write the conditions from stored values or use route "clarify".`);
    }
    if (!t.stages) throw new ToolInputError(`"${t.term}" is guidance, not a stage: ${t.meaning}`);
    if (t.collection !== coll) throw new ToolInputError(`"${t.term}" is defined on ${t.collection}, not ${coll}: run this query on ${t.collection}.`);
    notes.push(`definition "${t.term}"${t.source && t.source !== 'chatbot' ? ' (as on the TMS dashboard)' : ''}`);
    return structuredClone(t.stages) as Document[];
  }
}

/** One glossary for the process (re-reads the file when it changes). */
export const glossary = new Glossary();

function dot(a: readonly number[], b: readonly number[]): number {
  let s = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) s += (a[i] as number) * (b[i] as number);
  return s;
}
