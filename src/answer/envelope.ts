/**
 * The answer envelope: typed blocks built deterministically from query results (no model involved), so numbers on
 * screen are exactly what the database returned. The web UI renders the blocks (metric cards, tables, charts); the
 * CLI and the conversation history use the markdown version.
 */
import type { Cell, QueryRun, Row } from '../query/execute.js';
import { MAX_ROWS } from '../query/execute.js';
import type { Plan } from '../semantic/spec.js';

export type Scalar = string | number | boolean | null;
export type Block =
  | { type: 'metric'; label: string; value: Scalar; title?: string }
  | { type: 'table'; title?: string; columns: string[]; rows: Scalar[][]; total: number; truncated: boolean }
  | { type: 'chart'; title?: string; kind: 'bar' | 'line'; labels: string[]; series: { name: string; values: (number | null)[] }[] }
  | { type: 'text'; text: string };

export interface Envelope {
  blocks: Block[];
  /** One line per query: what it counted (the model's purpose). */
  interpretation: string[];
  /** Fixes and decisions worth showing (resolved names, values not used as filters…). */
  notes: string[];
  /** The executed queries as the model wrote them ("Query used"). */
  queries: { purpose: string; collection: string; pipeline: unknown[] }[];
}

/** Words that stay upper-case in headers. */
const ACRONYMS = new Set(['qa', 'tl', 'atl', 'qatl', 'kpi', 'poc', 'id', 'rd', 'ops', 'ui', 'url']);
/** "passRatePct" -> "Pass rate %", "qaPerson" -> "QA person", "on_time_rate" -> "On time rate". */
export const humanize = (k: string): string => {
  if (k === '_id') return 'Group';
  const words = k.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_.]+/g, ' ').trim().split(/\s+/).map((w) => w.toLowerCase());
  return words.map((w, i) => {
    if (w === 'pct' || w === 'percent') return '%';
    if (ACRONYMS.has(w)) return w.toUpperCase();
    return i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w;
  }).join(' ');
};

function scalar(v: Cell): Scalar {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => (x !== null && typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ');
  return Object.entries(v).map(([k, x]) => `${k}: ${String(scalar(x))}`).join('; ');
}

/** _id objects ({month: …, status: …}) become columns; a scalar _id is the group label. */
function flatten(row: Row, groupKey?: string): Record<string, Scalar> {
  const out: Record<string, Scalar> = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === '_id' && v !== null && typeof v === 'object' && !Array.isArray(v)) for (const [a, b] of Object.entries(v)) out[a] = scalar(b);
    else if (k === '_id') { if (v !== null) out[groupKey ?? '_id'] = scalar(v); }
    else out[k] = scalar(v);
  }
  return out;
}

const isNum = (v: Scalar): v is number => typeof v === 'number';
const DATE_LABEL = /^\d{4}(-\d{2}){0,2}$/;

function blocksFor(run: QueryRun, present: Plan['present'], single: boolean): Block[] {
  const rows = (run.rows ?? []).map((r) => flatten(r, run.groupKey));
  const title = single ? present?.title : run.purpose;
  if (!rows.length) {
    // $count / a total over everything returns no document when nothing matches: that is a zero, not "no data".
    const groupedAll = run.pipeline.some((s) => '$group' in s && (s['$group'] as Record<string, unknown>)['_id'] === null);
    if (run.countName || groupedAll) return [{ type: 'metric', label: humanize(run.countName ?? 'count'), value: 0, ...(title ? { title } : {}) }];
    return [{ type: 'text', text: 'No matching records.' }];
  }
  const first = rows[0] as Record<string, Scalar>;
  const keys = Object.keys(first);
  const nums = keys.filter((k) => isNum(first[k] ?? null));
  // One row of numbers (a count, a total, a rate, a few KPIs): metric cards.
  if (rows.length === 1 && nums.length >= 1 && nums.length <= 6 && keys.length === nums.length) {
    return nums.map((k) => ({ type: 'metric' as const, label: humanize(k), value: first[k] ?? null, ...(title ? { title } : {}) }));
  }
  // One record with many fields (a task / website / person card): one line per field, empty fields left out.
  if (rows.length === 1 && keys.length > 5) {
    const filled = keys.filter((k) => first[k] !== null && first[k] !== undefined && first[k] !== '');
    return [{ type: 'table', ...(title ? { title } : {}), columns: ['Field', 'Value'], rows: filled.map((k) => [humanize(k), first[k] ?? null]), total: 1, truncated: false }];
  }
  // Label columns (names, codes, months) first: Mongo puts kept fields before computed ones, which can leave the
  // person column after the numbers.
  const all = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const numeric = (c: string): boolean => rows.every((r) => r[c] === null || r[c] === undefined || isNum(r[c] as Scalar));
  const columns = numeric(all[0] as string) && all.some((c) => !numeric(c)) ? [...all.filter((c) => !numeric(c)), ...all.filter(numeric)] : all;
  const table: Block = { type: 'table', ...(title ? { title } : {}), columns: columns.map(humanize), rows: rows.map((r) => columns.map((c) => r[c] ?? null)), total: rows.length, truncated: run.truncated ?? false };
  // Chart: asked for, or a time series (first column looks like dates) with numeric columns.
  const label = columns[0] as string;
  const numericCols = columns.filter((c) => c !== label && rows.every((r) => r[c] === null || r[c] === undefined || isNum(r[c] as Scalar))).slice(0, 3);
  const timeSeries = rows.length >= 3 && rows.every((r) => typeof r[label] === 'string' && DATE_LABEL.test(r[label] as string));
  const wantChart = present?.kind === 'chart' || (present?.kind !== 'table' && timeSeries);
  if (wantChart && numericCols.length && rows.length <= 60) {
    const chart: Block = {
      type: 'chart', kind: timeSeries ? 'line' : 'bar', ...(title ? { title } : {}),
      labels: rows.map((r) => String(r[label] ?? '(none)')),
      series: numericCols.map((c) => ({ name: humanize(c), values: rows.map((r) => (isNum(r[c] ?? null) ? r[c] as number : null)) })),
    };
    return [chart, table];
  }
  return [table];
}

export function buildEnvelope(runs: QueryRun[], plan: Plan): Envelope {
  const ok = runs.filter((r) => !r.error);
  const notes = [...new Set(ok.flatMap((r) => r.notes))];
  for (const t of plan.termsNotUsed) notes.push(`"${t.term}" not used as a condition: ${t.reason}`);
  return {
    blocks: ok.flatMap((r) => blocksFor(r, plan.present, ok.length === 1)),
    interpretation: ok.map((r) => r.purpose),
    notes,
    queries: ok.map((r) => ({ purpose: r.purpose, collection: r.collection, pipeline: r.pipeline })),
  };
}

// ------------------------------------------------------------------ markdown (CLI, history, logs)

const cellText = (v: Scalar): string => (v === null ? '—' : String(v).replace(/\|/g, '\\|').replace(/\n/g, ' '));

export function envelopeMarkdown(env: Envelope): string {
  const parts: string[] = [];
  for (const b of env.blocks) {
    if (b.type === 'metric') parts.push(`${b.title ? `${b.title}: ` : ''}**${cellText(b.value)}** ${b.label.toLowerCase() === 'count' ? '' : b.label}`.trim());
    else if (b.type === 'text') parts.push(b.text);
    else if (b.type === 'table') {
      const head = `${b.title ? `**${b.title}**\n\n` : ''}| ${b.columns.join(' | ')} |\n| ${b.columns.map(() => '---').join(' | ')} |`;
      const body = b.rows.map((r) => `| ${r.map(cellText).join(' | ')} |`).join('\n');
      parts.push(`${head}\n${body}\n\n_${b.truncated ? `First ${MAX_ROWS} rows shown` : `${b.total} ${b.total === 1 ? 'row' : 'rows'}`}_`);
    }
  }
  if (env.interpretation.length) parts.push(`_Interpreted as: ${env.interpretation.join(' · ')}_`);
  if (env.notes.length) parts.push(`_Notes: ${env.notes.join('; ')}_`);
  return parts.join('\n\n');
}

/** Compact text of the results for the narrator and for follow-up context (bounded size). */
export function digest(runs: QueryRun[], maxChars = 2000): string {
  const parts = runs.filter((r) => !r.error).map((r) => {
    const rows = (r.rows ?? []).slice(0, 15).map((x) => flatten(x, r.groupKey));
    const total = r.rows?.length ?? 0;
    return `${r.purpose}\n${rows.length ? JSON.stringify(rows) : r.countName ? `[{"${r.countName}":0}]` : '(no rows)'}${total > rows.length ? ` …(${r.truncated ? `${MAX_ROWS}+` : total} rows)` : ''}`;
  });
  const s = parts.join('\n\n');
  return s.length > maxChars ? `${s.slice(0, maxChars)}…` : s;
}
