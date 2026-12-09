/**
 * Several picks of the same question (understand.ts pickMany), compared by the form each one becomes: when they agree
 * the bot answers; when they do not, the model was not sure, and the bot asks which reading was meant instead of
 * stating a number it may have guessed. Pure: no model, no database.
 */
import { dimsOf, getMetric } from '../metrics/catalog.js';
import type { Form } from './form.js';
import type { Choice } from './understand.js';
import type { Verified } from './verify.js';

export type Agreement = 'majority' | 'unanimous';

export interface Agreed {
  /** The pick to go on with (the first one when they all agree). */
  choice: Choice;
  verified: Verified;
  /** The picks disagreed: ask the user, with one option (a question to re-ask) per distinct reading. */
  ask?: string[];
  /** How many picks gave the winning form, of how many. */
  votes: [number, number];
}

/** What a pick decided, as one comparable key: the metric and its filters (or why it has none). */
export function formKey(v: Verified): string {
  if (v.unclear?.length) return 'unclear';
  if (v.ask) return 'ask';
  if (v.problem) return 'problem';
  const filters = v.form.filters.map((x) => `${x.field}|${x.op}|${x.value.toLowerCase()}`).sort().join(',');
  return `${v.form.metric}|${filters}`;
}

const OP_WORD: Record<string, string> = { eq: '', ne: 'not ', gt: 'more than ', gte: 'at least ', lt: 'less than ', lte: 'at most ', exists: '', contains: 'containing ' };

/** A form as a question the user can click to ask again ("how many Open domains with Developer Ajay Chauhan"). */
export function optionQuestion(f: Form): string {
  const m = getMetric(f.metric);
  if (!m) return f.metric;
  const dims = dimsOf(m);
  const parts = [`${f.show === 'list' ? 'list' : 'how many'} ${m.label}`];
  const filters = f.filters.map((x) => `${dims[x.field]?.label ?? x.field} ${OP_WORD[x.op] ?? ''}${x.value}`);
  if (filters.length) parts.push(`with ${filters.join(' and ')}`);
  if (f.groupBy) parts.push(`per ${dims[f.groupBy]?.label ?? f.groupBy}`);
  if (f.period) parts.push(f.period.replace(/_/g, ' '));
  else if (f.from || f.to) parts.push(`from ${f.from || '…'} to ${f.to || '…'}`);
  return parts.join(' ');
}

/**
 * The picks' verdict: the first pick when every pick gives the same form; with "majority", the form most picks give
 * when that is more than half; otherwise the distinct forms become options for the user. When fewer than two picks
 * gave a usable form there is nothing to offer, and the first pick goes on (its own checks then decide).
 */
export function agree(choices: readonly Choice[], build: (c: Choice) => Verified, mode: Agreement): Agreed {
  const built = choices.map((choice) => { const verified = build(choice); return { choice, verified, key: formKey(verified) }; });
  const first = built[0];
  if (!first) throw new Error('agree: no picks');
  const n = built.length;
  const tally = new Map<string, number>();
  for (const b of built) tally.set(b.key, (tally.get(b.key) ?? 0) + 1);
  const [topKey, topVotes] = [...tally.entries()].sort((a, b) => b[1] - a[1])[0] as [string, number];
  if (tally.size === 1) return { choice: first.choice, verified: first.verified, votes: [n, n] };
  if (mode === 'majority' && topVotes * 2 > n) {
    const w = built.find((b) => b.key === topKey) ?? first;
    return { choice: w.choice, verified: w.verified, votes: [topVotes, n] };
  }
  const usable = new Map<string, Form>();
  for (const b of built) if (!['unclear', 'ask', 'problem'].includes(b.key) && !usable.has(b.key)) usable.set(b.key, b.verified.form);
  if (usable.size < 2) return { choice: first.choice, verified: first.verified, votes: [tally.get(first.key) ?? 1, n] };
  return { choice: first.choice, verified: first.verified, ask: [...new Set([...usable.values()].map(optionQuestion))].slice(0, 4), votes: [topVotes, n] };
}
