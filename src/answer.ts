/**
 * Turns results into the answer: typed blocks for the web page and the same content as markdown (CLI, logs, tests).
 * Every number comes from code; no model writes or rephrases a number.
 */
import type { Card } from './records.js';
import type { MetricQuery } from './understand/check.js';
import type { MetricResult, Totals } from './metrics/run.js';
import { distinctOf } from './metrics/build.js';

export type Block =
  | { type: 'metric'; label: string; value: string; sub?: string }
  | { type: 'table'; title?: string; columns: string[]; rows: string[][] }
  | { type: 'text'; text: string }
  | { type: 'options'; options: string[] };

export interface Answer {
  kind: 'metric' | 'record' | 'search' | 'clarify' | 'unsupported' | 'error';
  /** "Understood: Currently in delay · Developer Ajay Chauhan · completed 2026-11-01 to 2026-11-30" */
  understood?: string;
  /** The metric's rule in plain words. */
  countedAs?: string;
  blocks: Block[];
  notes: string[];
  /** Everything above as markdown. */
  text: string;
}

const COLUMN_LABELS: Record<string, string> = {
  name: 'Website', taskId: 'Project', status: 'Status', developers: 'Developers', targetDate: 'Target date', completeDate: 'Completed',
  projectCode: 'Project', title: 'Title', department: 'Department', taskType: 'Task type', taskAssignedDate: 'Assigned',
  'escalations.title': 'Escalation', 'escalations.status': 'Status', 'escalations.raisedBy': 'Raised by', 'escalations.raisedAt': 'Raised',
  role: 'Role', designation: 'Designation', reportingTo: 'Reports to', isActive: 'Active',
  domainId: 'Website', qaOutcome: 'QA outcome', qaResult: 'QA result', assignedTo: 'QA person', round: 'Round', submittedAt: 'Submitted for QA',
};

const fmt = (n: number): string => n.toLocaleString('en-US');
const pct = (a: number, b: number): string => (b ? `${(Math.round((a / b) * 1000) / 10).toFixed(1)}%` : '–');

export function understoodLine(q: MetricQuery): string {
  const parts = [q.metric.label];
  for (const f of q.filters) parts.push(`${f.label}: ${f.shown.join(' or ')}`);
  if (q.period) parts.push(q.period.text);
  if (q.groupBy) parts.push(`by ${q.groupBy.dim.label}`);
  if (q.show === 'list' && !q.groupBy) parts.push('list');
  if (q.limit && q.groupBy) parts.push(`top ${q.limit}`);
  return parts.join(' · ');
}

function totalsLine(q: MetricQuery, t: Totals): string {
  const d = distinctOf(q.metric);
  let s = `**${fmt(t.rows)}** ${q.metric.unit}`;
  if (d && t.distinct !== undefined) s += ` across **${fmt(t.distinct)}** ${d.label}`;
  const ms = (q.metric.measures ?? []).map((m) => `${m.label}: **${fmt(t.measures[m.id] ?? 0)}**`);
  if (q.metric.rate) ms.push(`${q.metric.rate.label}: **${pct(t.measures[q.metric.rate.measure] ?? 0, t.rows)}**`);
  return ms.length ? `${s}. ${ms.join(' · ')}` : `${s}.`;
}

function tableMarkdown(columns: string[], rows: string[][]): string {
  const esc = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  return [`| ${columns.map(esc).join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(esc).join(' | ')} |`)].join('\n');
}

function toMarkdown(a: Omit<Answer, 'text'>): string {
  const out: string[] = [];
  for (const b of a.blocks) {
    if (b.type === 'metric') out.push(`${b.label}: ${b.value}${b.sub ? ` (${b.sub})` : ''}`);
    else if (b.type === 'text') out.push(b.text);
    else if (b.type === 'options') out.push(b.options.map((o) => `- ${o}`).join('\n'));
    else out.push(`${b.title ? `**${b.title}**\n\n` : ''}${tableMarkdown(b.columns, b.rows)}`);
  }
  if (a.understood) out.push(`_Understood: ${a.understood}_`);
  if (a.countedAs) out.push(`_Counted as: ${a.countedAs}_`);
  for (const n of a.notes) out.push(`_Note: ${n}_`);
  return out.join('\n\n');
}

export const finish = (a: Omit<Answer, 'text'>): Answer => ({ ...a, text: toMarkdown(a) });

export function metricAnswer(q: MetricQuery, r: MetricResult, excluded: number): Answer {
  const m = q.metric;
  const blocks: Block[] = [];
  const d = distinctOf(m);
  if (r.kind === 'count') {
    blocks.push({ type: 'text', text: `${m.label}: ${totalsLine(q, r)}` });
  } else if (r.kind === 'groups') {
    const columns = [q.groupBy?.dim.label ?? 'Value', m.unit, ...(d ? [d.label] : []), ...(m.measures ?? []).map((x) => x.label), ...(m.rate ? [m.rate.label] : [])];
    const rows = r.groups.map((g) => [g.label, fmt(g.rows), ...(d ? [fmt(g.distinct ?? 0)] : []), ...(m.measures ?? []).map((x) => fmt(g.measures[x.id] ?? 0)), ...(m.rate ? [pct(g.measures[m.rate.measure] ?? 0, g.rows)] : [])]);
    const total = r.groups.reduce((s, g) => s + g.rows, 0);
    const top = r.groups[0];
    blocks.push({ type: 'text', text: r.groups.length ? `${m.label} by ${q.groupBy?.dim.label}: ${r.groups.length} group${r.groups.length === 1 ? '' : 's'}${top ? `; the largest is **${top.label}** with **${fmt(top.rows)}** ${m.unit}` : ''}.` : `No ${m.unit} match.` });
    if (rows.length) blocks.push({ type: 'table', columns, rows });
    if (q.groupBy?.dim.array && r.groups.length > 1) blocks.push({ type: 'text', text: `A record with several ${q.groupBy.dim.label.toLowerCase()}s counts once for each (${fmt(total)} in all).` });
  } else {
    blocks.push({ type: 'text', text: `${m.label}: ${totalsLine(q, r.total)}${r.rows.length < r.total.rows ? ` Showing the first ${fmt(r.rows.length)}.` : ''}` });
    if (r.rows.length) blocks.push({ type: 'table', columns: r.columns.map((c) => COLUMN_LABELS[c] ?? c), rows: r.rows.map((row) => r.columns.map((c) => row[c] ?? '')) });
  }
  const notes = [...q.notes];
  if (excluded && (m.collection === 'domains' || m.collection === 'qadatas')) notes.push(`${fmt(excluded)} domain records of deleted tasks are left out, as on the dashboard.`);
  return finish({ kind: 'metric', understood: understoodLine(q), countedAs: `${m.description} (source: ${m.source})`, blocks, notes });
}

export function recordAnswer(cards: Card[]): Answer {
  const blocks: Block[] = cards.map((c) => (c.fields
    ? { type: 'table', title: c.title, columns: ['Field', 'Value'], rows: c.fields.map(([k, v]) => [k, v]) }
    : { type: 'table', title: c.title, columns: c.table?.columns ?? [], rows: c.table?.rows ?? [] }));
  return finish({ kind: 'record', blocks, notes: [] });
}

export function clarifyAnswer(question: string, options: string[]): Answer {
  return finish({ kind: 'clarify', blocks: [{ type: 'text', text: question }, ...(options.length ? [{ type: 'options' as const, options }] : [])], notes: [] });
}

export function messageAnswer(kind: Answer['kind'], text: string, options: string[] = []): Answer {
  return finish({ kind, blocks: [{ type: 'text', text }, ...(options.length ? [{ type: 'options' as const, options }] : [])], notes: [] });
}
