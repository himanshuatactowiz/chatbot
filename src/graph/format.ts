import type { SpecResult } from '../semantic/compile.js';
import type { ToolRun } from './graph.js';

type Json = unknown;
type Obj = Record<string, Json>;

const isObj = (v: Json): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const asArr = (v: Json): Json[] => (Array.isArray(v) ? v : []);
const asObjs = (v: Json): Obj[] => asArr(v).filter(isObj);
const humanize = (k: string): string => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const plural = (n: number, one: string, many = `${one}s`): string => (n === 1 ? one : many);

function cell(v: Json): string {
  if (v === null || v === undefined || v === '') return '—';
  if (Array.isArray(v)) return v.length ? v.map(cell).join(', ') : '—';
  if (isObj(v)) return Object.entries(v).map(([k, x]) => `${k}: ${cell(x)}`).join('; ');
  return String(v).replace(/\|/g, '/').replace(/\n/g, ' ');
}

function table(headers: string[], rows: Json[][]): string {
  if (!rows.length) return '_No rows._';
  return [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');
}

function bullets(items: string[]): string {
  return items.map((i) => `- ${i}`).join('\n');
}

function breakdown(o: Json): string {
  return isObj(o) ? Object.entries(o).map(([k, n]) => `${k}: ${String(n)}`).join(', ') || '—' : '—';
}

function filtersLine(out: Obj): string {
  const f = asArr(out['filtersApplied']);
  const note = typeof out['note'] === 'string' ? `\n\n_Note: ${out['note']}_` : '';
  return `${note}${f.length ? `\n\n_Filters: ${f.map(String).join('; ')}_` : ''}`;
}

// ---------- one formatter per tool ----------
const FORMATTERS: Record<string, (o: Obj) => string> = {
  count(o) {
    const n = Number(o['count']);
    const e = String(o['entity']);
    const noun = n === 1 && e.endsWith('s') ? e.slice(0, -1) : e;
    const d = o['matchingDomains'];
    const domains = typeof d === 'number' ? ` (${n === 1 ? 'it has' : 'together they have'} **${d}** matching ${plural(d, 'domain')})` : '';
    return `There ${n === 1 ? 'is' : 'are'} **${n}** ${noun}${asArr(o['filtersApplied']).length ? ' matching your filters' : ' in total'}${domains}.${filtersLine(o)}`;
  },

  stat(o) {
    return `${humanize(String(o['op']))} of **${String(o['field'])}** in ${String(o['entity'])}: **${cell(o['value'])}** (across ${String(o['recordsConsidered'])} records).${filtersLine(o)}`;
  },

  group_count(o) {
    const groups = asObjs(o['groups']);
    const hasValue = groups.some((g) => g['value'] !== undefined);
    const hasDomains = groups.some((g) => g['domains'] !== undefined);
    const total = hasDomains ? Number(o['matchedDocuments']) : groups.reduce((t, g) => t + Number(g['count'] ?? 0), 0);
    const head = `**${String(o['entity'])}** grouped by **${String(o['groupBy'])}** — ${groups.length} ${plural(groups.length, 'group')}, ${total} ${hasDomains ? 'distinct tasks' : 'records'}`;
    const headers = ['Group', hasDomains ? 'Tasks' : 'Count', ...(hasDomains ? ['Domains'] : []), ...(hasValue ? ['Value'] : [])];
    return `${head}\n\n${table(headers, groups.map((g) => [g['key'], g['count'], ...(hasDomains ? [g['domains']] : []), ...(hasValue ? [g['value']] : [])]))}${filtersLine(o)}`;
  },

  list_records(o) {
    const rows = asObjs(o['rows']);
    const cols = rows[0] ? Object.keys(rows[0]) : [];
    const shown = Number(o['returned']);
    const total = Number(o['totalMatching']);
    const tasks = o['distinctTasks'];
    const head = `Showing **${shown}** of **${total}** matching ${String(o['entity'])}${typeof tasks === 'number' ? ` (across **${tasks}** ${plural(tasks, 'task')})` : ''}`;
    return `${head}\n\n${table(cols.map(humanize), rows.map((r) => cols.map((c) => r[c])))}${filtersLine(o)}`;
  },

  person_overview(o) {
    const matches = asObjs(o['matches']);
    return matches.map((m) => {
      const lines: string[] = [];
      const tasks = isObj(m['tasks']) ? m['tasks'] : {};
      const label: Record<string, string> = { asDeveloper: 'As developer', asTeamLead: 'As team lead', asManager: 'As manager', createdBy: 'Created / assigned by them' };
      lines.push(`### ${cell(m['person'])}`);
      lines.push(`${cell(m['role'])} · ${cell(m['department'])}${m['designation'] ? ` · ${cell(m['designation'])}` : ''} · ${m['active'] ? 'active' : 'inactive'}`);
      if (asArr(m['reportsTo']).length) lines.push(`Reports to: ${cell(m['reportsTo'])}`);
      lines.push('', '**Tasks**');
      let any = false;
      for (const [k, v] of Object.entries(tasks)) {
        if (!isObj(v)) continue;
        const n = Number(v['count']);
        if (n === 0) continue;
        any = true;
        const recent = asArr(v['recent']).map(String);
        lines.push(`- ${label[k] ?? humanize(k)}: **${n}** ${plural(n, 'task')}${recent.length ? ` (latest: ${recent.slice(0, 5).join('; ')}${n > 5 ? '; …' : ''})` : ''}`);
      }
      if (!any) lines.push('- No tasks are linked to this person (as developer, team lead, manager or creator).');
      const dom = isObj(m['domainsAsDeveloper']) ? m['domainsAsDeveloper'] : {};
      lines.push('', '**Domains as developer**', Number(dom['total']) ? `- **${String(dom['total'])}** total (${breakdown(dom['byStatus'])})` : '- None');
      const qa = isObj(m['qa']) ? m['qa'] : {};
      if (Number(qa['submittedToQa']) || Number(qa['assignedAsQaReviewer'])) {
        lines.push('', '**QA**', `- Submitted to QA: ${String(qa['submittedToQa'])}`, `- Assigned as QA reviewer: ${String(qa['assignedAsQaReviewer'])}`);
      }
      return lines.join('\n');
    }).join('\n\n---\n\n') || 'No matching person found.';
  },

  team_hierarchy(o) {
    const matches = asObjs(o['matches']);
    return matches.map((m) => {
      const lines: string[] = [`### ${cell(m['person'])}`, `${cell(m['role'])} · ${cell(m['department'])}`];
      lines.push(asArr(m['reportsTo']).length ? `Reports to: **${cell(m['reportsTo'])}**` : 'Reports to: nobody (top of the chain)');
      const levels = asObjs(m['activeReports']);
      const total = levels.reduce((t, l) => t + Number(l['count'] ?? 0), 0);
      if (!total) { lines.push('', 'No active team members report to this person.'); return lines.join('\n'); }
      for (const l of levels) {
        const people = asArr(l['people']).map(String);
        const n = Number(l['count']);
        lines.push('', `**${humanize(String(l['level']))} reports — ${n}**`, bullets(people), n > people.length ? `- …and ${n - people.length} more` : '');
      }
      lines.push('', `_${total} active ${plural(total, 'person', 'people')} in total under ${cell(m['person'])}._`);
      return lines.filter((x, i, a) => !(x === '' && a[i - 1] === '')).join('\n');
    }).join('\n\n---\n\n') || 'No matching person found.';
  },







  kpi_target_progress(o) {
    const rows = asObjs(o['rows']);
    const pct = (r: Obj): string => { const done = Number(r['tasksCompletedInMonth']); const t = Number(r['target']); return `${done} / ${t} (${Math.round((done / Math.max(t, 1)) * 100)}%)${done >= t ? ' ✓' : ''}`; };
    return `**KPI targets for ${cell(o['month'])}**\n\n${table(['Person', 'Target', 'Assigned this month', 'Completed vs target'], rows.map((r) => [r['person'], r['target'], r['tasksAssignedInMonth'], pct(r)]))}\n\n_Tasks assigned to several team leads at once count for each of them._`;
  },

};

/** Fallback for tools without a dedicated layout: flat key/value list, tables for arrays of objects. */
function generic(o: Obj): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    if (k === 'filtersApplied') continue;
    const objs = asObjs(v);
    if (objs.length && objs.length === asArr(v).length) {
      const cols = [...new Set(objs.flatMap((r) => Object.keys(r)))].slice(0, 8);
      lines.push(`**${humanize(k)}**\n\n${table(cols.map(humanize), objs.map((r) => cols.map((c) => r[c])))}`);
    } else lines.push(`- **${humanize(k)}**: ${cell(v)}`);
  }
  return `${lines.join('\n')}${filtersLine(o)}`;
}

/**
 * One renderer for every query result, driven by its shape (number / list / groups / value) — no per-question
 * formatting. Always ends with how the question was understood and any adjustments made to the model's plan.
 */
export function formatSpecResult(r: SpecResult, notes: string[] = []): string {
  const ent = r.entity;
  let body: string;
  if (r.mode === 'count') {
    const n = r.count ?? 0;
    body = `**${n}** ${n === 1 && ent.endsWith('s') ? ent.slice(0, -1) : ent}`;
  } else if (r.mode === 'value') {
    const pct = /rate|%/i.test(r.measureLabel ?? '');
    body = `**${r.value === null || r.value === undefined ? '—' : `${String(r.value)}${pct ? '%' : ''}`}** — ${r.measureLabel ?? 'value'} (over ${String(r.count ?? 0)} ${ent})`;
  } else if (r.mode === 'list') {
    const rows = r.rows ?? [];
    const cols = rows[0] ? Object.keys(rows[0]) : [];
    body = `Showing **${rows.length}** of **${String(r.total ?? rows.length)}** ${ent}\n\n${table(cols.map(humanize), rows.map((x) => cols.map((c) => x[c])))}`;
  } else {
    const groups = r.groups ?? [];
    const label = r.measureLabel && r.measureLabel !== 'count' ? r.measureLabel : 'Count';
    const showCount = label !== 'Count';
    const head = groups.length === 1 && (r.total ?? 0) >= 1
      ? `**${groups[0]?.key ?? ''}** — ${String(groups[0]?.value ?? '—')}${showCount ? ` (${label})` : ''}`
      : `**${String(r.total ?? groups.length)}** ${plural(r.total ?? groups.length, 'group')}${(r.total ?? 0) > groups.length ? ` (top ${groups.length} shown)` : ''}`;
    body = `${head}\n\n${table(['Group', label, ...(showCount ? ['Records'] : [])], groups.map((g) => [g.key, g.value, ...(showCount ? [g.count] : [])]))}`;
  }
  const lines = [body, `_Interpreted as: ${r.interpretation}_`];
  if (notes.length) lines.push(`_Adjusted to match your question: ${notes.join('; ')}_`);
  return lines.join('\n\n');
}

/** The question was ambiguous: ask, listing the real options. */
export function clarifyMessage(c: { question: string; options: string[] }): string {
  return `${c.question}\n\n${bullets(c.options.map((o) => `**${o}**`))}\n\nReply with the one you mean and I'll run the query.`;
}

/** Shown when a count/list question could not be turned into a valid query: no guessed numbers. */
export function cannotQueryMessage(runs: ToolRun[]): string {
  const lastErr = [...runs].reverse().find((r) => r.error);
  const last = lastErr?.error;
  // A word we couldn't map, with close real values: offer them instead of guessing.
  const suggest = lastErr?.suggest;
  if (suggest?.options.length) return clarifyMessage({ question: `I'm not sure what "${suggest.term}" means here. Did you mean one of these?`, options: suggest.options });
  return [
    "I couldn't build an exact database query for this question, so I won't guess a number from a few similar records.",
    last ? `\n_Last error: ${last.length > 400 ? `${last.slice(0, 399)}…` : last}_` : '',
    '\nTry naming the status, person, project code or date range exactly (for example "how many domains are Under-Development").',
  ].join('\n');
}

/** Deterministic, exact rendering of tool results (no language model involved). */
export function formatToolRuns(runs: ToolRun[]): string {
  const good = runs.filter((r) => r.output);
  if (!good.length) return cannotQueryMessage(runs);
  return good.map((r) => {
    const body = (FORMATTERS[r.tool] ?? generic)(r.output as Obj);
    return r.notes?.length ? `${body}\n\n_Adjusted to match your question: ${r.notes.join('; ')}_` : body;
  }).join('\n\n');
}
