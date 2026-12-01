/**
 * Critic for model-written calls: checks them against what the extractor read from the question (extract.ts).
 * Drifted values are replaced by the user's own wording, missing stated conditions are added, invented fields
 * are dropped, and dates come from exact parsing instead of the model's arithmetic. Used for query specs
 * (semantic/verify.ts) and capability calls. Every change is reported back so the answer can show it.
 */
import type { EntityName } from './catalog.js';
import type { Filter, QueryEngine } from './engine.js';
import { dateField, dateFilters, type Extracted } from './extract.js';

const LOOSE = (s: string): string => s.toLowerCase().replace(/[^a-z0-9&]/g, '').replace(/s$/, '');
const CORE_FILTER_TOOLS = new Set(['count', 'list_records', 'group_count', 'stat']);
const linked = (a: EntityName, b: EntityName): boolean => a === b || (a === 'tasks' && b === 'domains') || (a === 'domains' && b === 'tasks');

export interface Grounded { args: Record<string, unknown>; notes: string[] }

/** Checks a model tool call against the question and repairs it. Never throws: unknown shapes pass through. */
export interface GroundOptions {
  /** Let the entity the user named override the model's (default true). Off for query specs, which use links. */
  switchEntity?: boolean;
  /** Fields already constrained elsewhere (link paths, segments): never add a filter for them. */
  covered?: string[];
}

export async function groundArgs(tool: string, rawArgs: unknown, ex: Extracted | undefined, engine: QueryEngine, opts: GroundOptions = {}): Promise<Grounded> {
  if (!ex || typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) return { args: (rawArgs ?? {}) as Record<string, unknown>, notes: [] };
  const args: Record<string, unknown> = { ...(rawArgs as Record<string, unknown>) };
  const notes: string[] = [];
  const q = ex.question.toLowerCase();
  const said = (v: unknown): boolean => typeof v === 'string' && LOOSE(v).length > 0 && LOOSE(q).includes(LOOSE(v));

  // ---- tools with a person argument ----
  if ((tool === 'person_overview' || tool === 'team_hierarchy') && ex.people.length === 1) {
    const p = ex.people[0] as Extracted['people'][number];
    if (typeof args['person'] !== 'string' || !said(args['person'])) { notes.push(`person "${String(args['person'])}" -> "${p.text}" (as you wrote it)`); args['person'] = p.text; }
  }

  // ---- tools with fromDate/toDate ----
  if (ex.date && ('fromDate' in args || 'toDate' in args || ['developer_workload', 'qa_pass_rate', 'annotation_stats'].includes(tool))) {
    const to = new Date(`${ex.date.toExclusive}T00:00:00Z`); to.setUTCDate(to.getUTCDate() - 1);
    const toDate = to.toISOString().slice(0, 10);
    if (args['fromDate'] !== ex.date.from || args['toDate'] !== toDate) notes.push(`dates set to ${ex.date.from} … ${toDate} ("${ex.date.text}")`);
    args['fromDate'] = ex.date.from; args['toDate'] = toDate;
  }
  if (tool === 'developer_workload') {
    const st = ex.mentions.find((m) => m.field === 'status');
    if (st && args['status'] !== st.text) { notes.push(`status "${String(args['status'] ?? '')}" -> "${st.text}"`); args['status'] = st.text; }
    const rg = ex.mentions.find((m) => m.field === 'Region');
    if (rg && args['region'] !== rg.text) { notes.push(`region -> "${rg.text}"`); args['region'] = rg.text; }
  }

  if (!CORE_FILTER_TOOLS.has(tool) && tool !== 'tasks_timeline_stats' && tool !== 'terminations_breakdown') return { args, notes };

  // ---- entity: the one the user named wins (tasks <-> domains) ----
  let entity = (typeof args['entity'] === 'string' ? args['entity'] : tool === 'terminations_breakdown' ? 'domains' : 'tasks') as EntityName;
  if (opts.switchEntity !== false && CORE_FILTER_TOOLS.has(tool) && ex.entity && ex.entity !== entity && linked(ex.entity, entity)) {
    notes.push(`entity ${entity} -> ${ex.entity} (you asked about ${ex.entity})`);
    entity = ex.entity; args['entity'] = entity;
  }

  const filters: Filter[] = Array.isArray(args['filters']) ? [...(args['filters'] as Filter[])] : [];
  const out: Filter[] = [];
  const covered = new Set<string>(opts.covered ?? []);
  let codesUsed = false;
  let dateUsed = false;
  for (const f of filters) {
    if (typeof f !== 'object' || f === null || typeof f.field !== 'string') { out.push(f); continue; }
    // An invented field ("domainType") whose value is really part of something the user said ("app and web")
    // would otherwise be fuzzy-matched to an unrelated field (it once became "developers"): drop it.
    if (!engine.locateExact(entity, f.field)) {
      const vals = (Array.isArray(f.value) ? f.value : [f.value]).map((v) => LOOSE(String(v)));
      const owner = ex.mentions.find((m) => vals.every((v) => v && LOOSE(m.text).includes(v)));
      if (owner) { notes.push(`dropped unknown field "${f.field}" (its value belongs to ${owner.field} "${owner.text}")`); continue; }
    }
    let loc;
    try { loc = await engine.locate(entity, f.field); } catch { out.push(f); continue; }
    covered.add(loc.name);
    const kind = loc.def.kind;
    if (kind === 'enum') {
      const mine = ex.mentions.filter((m) => m.field === loc.name && linked(entity, m.entity));
      const values = Array.isArray(f.value) ? f.value : [f.value];
      if (mine.length && !values.every((v) => mine.some((m) => LOOSE(m.text) === LOOSE(String(v))))) {
        const value = mine.length === 1 ? (mine[0] as { text: string }).text : mine.map((m) => m.text);
        notes.push(`${loc.name} "${values.join(', ')}" -> "${mine.map((m) => m.text).join(', ')}" (your wording)`);
        // The user's mention is a positive condition: keeping the model's "ne" would invert it ("ne pass" -> "ne failed").
        out.push({ field: f.field, op: mine.length === 1 ? 'eq' : 'in', value } as Filter);
        continue;
      }
      if (!mine.length && f.op !== 'exists' && !values.some(said)) notes.push(`${loc.name} "${values.join(', ')}" was assumed (not in your question)`);
    } else if (kind === 'taskcode' || (loc.name === 'projectCode' && kind === 'string')) {
      if (ex.codes.length) {
        codesUsed = true;
        const values = (Array.isArray(f.value) ? f.value : [f.value]).map((v) => String(v).toUpperCase());
        if (!values.every((v) => ex.codes.includes(v))) {
          notes.push(`project code "${values.join(', ')}" -> "${ex.codes.join(', ')}"`);
          out.push(ex.codes.length === 1 ? { field: f.field, op: 'eq', value: ex.codes[0] as string } : { field: f.field, op: 'in', value: ex.codes });
          continue;
        }
      }
    } else if (kind === 'user' && ex.people.length === 1 && !said(f.value)) {
      const p = ex.people[0] as Extracted['people'][number];
      notes.push(`${loc.name} "${String(f.value)}" -> "${p.text}"`);
      out.push({ ...f, value: p.text });
      continue;
    } else if (kind === 'date' && ex.date && f.op !== 'exists') {
      // Replace the model's date arithmetic with the parsed range (once per field).
      if (!dateUsed) {
        dateUsed = true;
        const lastDay = new Date(new Date(`${ex.date.toExclusive}T00:00:00Z`).getTime() - 86_400_000).toISOString().slice(0, 10);
        const asBetween = (x: Filter): boolean => (x.op as string) === 'between' && Array.isArray(x.value) && x.value[0] === ex.date?.from && (x.value[1] === lastDay || x.value[1] === ex.date?.toExclusive);
        const same = filters.some((x) => x.field === f.field && asBetween(x))
          || (filters.some((x) => x.field === f.field && x.op === 'gte' && x.value === ex.date?.from) && filters.some((x) => x.field === f.field && x.op === 'lt' && x.value === ex.date?.toExclusive));
        if (!same) notes.push(`${loc.name} range set to ${ex.date.from} … before ${ex.date.toExclusive} ("${ex.date.text}")`);
        out.push({ field: f.field, op: 'gte', value: ex.date.from }, { field: f.field, op: 'lt', value: ex.date.toExclusive });
      }
      continue;
    }
    out.push(f);
  }

  // ---- conditions the user stated but the model dropped ----
  if (CORE_FILTER_TOOLS.has(tool)) {
    const groupBy = typeof args['groupBy'] === 'string' ? (await engine.locate(entity, args['groupBy']).catch(() => undefined))?.name : undefined;
    const byField = new Map<string, string[]>();
    for (const m of ex.mentions) if (linked(entity, m.entity) && !covered.has(m.field) && m.field !== groupBy) byField.set(m.field, [...(byField.get(m.field) ?? []), m.text]);
    for (const [field, vals] of byField) {
      notes.push(`added ${field} "${vals.join(', ')}" from your question`);
      out.push(vals.length === 1 ? { field, op: 'eq', value: vals[0] as string } : { field, op: 'in', value: vals });
    }
    if (ex.codes.length && !codesUsed && !covered.has('projectCode')) {
      notes.push(`added project code ${ex.codes.join(', ')}`);
      out.push(ex.codes.length === 1 ? { field: 'projectCode', op: 'eq', value: ex.codes[0] as string } : { field: 'projectCode', op: 'in', value: ex.codes });
    }
    const df0 = ex.date ? dateField(entity, ex.date.kind) : undefined;
    if (ex.date && !dateUsed && !(groupBy && df0 === groupBy) && !(df0 && covered.has(df0))) {
      const df = dateFilters(entity, ex.date);
      if (df.length) { notes.push(`added ${df[0]?.field} ${ex.date.from} … before ${ex.date.toExclusive} ("${ex.date.text}")`); out.push(...df); }
    }
  }
  if (out.length || 'filters' in args) args['filters'] = out;
  return { args, notes };
}
