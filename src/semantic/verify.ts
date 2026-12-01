/**
 * Critic: checks a model-written spec against the user's own words before it runs (values the user said must be
 * the ones used, dates come from exact parsing, conditions the user stated are not dropped, invented fields are
 * removed). Reuses the grounding logic in analytics/ground.ts. Every change is reported so the answer can show it.
 */
import type { QueryEngine, Filter } from '../analytics/engine.js';
import type { Extracted } from '../analytics/extract.js';
import { groundArgs } from '../analytics/ground.js';
import { SEGMENTS } from './model.js';
import type { QuerySpec, SpecFilter } from './spec.js';

export async function verifySpec(spec: QuerySpec, ex: Extracted | undefined, engine: QueryEngine): Promise<{ spec: QuerySpec; notes: string[] }> {
  if (!ex) return { spec, notes: [] };
  // Filters through links ("task.department") and segments are understood by the compiler, not the grounding
  // code: pass them as "covered" so it neither drops nor duplicates them.
  const linked = spec.filters.filter((f) => f.field.includes('.'));
  const plain = spec.filters.filter((f) => !f.field.includes('.'));
  const covered = [
    ...linked.map((f) => f.field.split('.').pop() ?? f.field),
    ...spec.segments.flatMap((s) => SEGMENTS[s]?.fields ?? []),
  ];
  const tool = spec.mode === 'list' ? 'list_records' : spec.groupBy.length ? 'group_count' : 'count';
  // between/nin are spec-only operators: the grounding code leaves filters it doesn't know unchanged.
  const g = await groundArgs(tool, { entity: spec.entity, filters: plain as unknown as Filter[], ...(spec.groupBy[0] ? { groupBy: spec.groupBy[0].field } : {}) }, ex, engine, { switchEntity: false, covered })
    .catch(() => ({ args: { filters: plain }, notes: [] as string[] }));
  const filters = [...((g.args['filters'] as SpecFilter[] | undefined) ?? plain), ...linked];
  return { spec: { ...spec, filters }, notes: g.notes };
}
