/**
 * Macros keep the model away from ids and date arithmetic:
 *   {"$user": "Ajay"}                    -> the user's ObjectId (ambiguous name -> asks the user which one)
 *   {"$task": "RD-652"}                  -> the task's ObjectId
 *   {"field": {"$inPeriod": "last_month"}}            -> {"$gte": start, "$lt": end}
 *   {"field": {"$inPeriod": ["2026-11-01","2026-11-30"]}}  (inclusive days)
 *   {"$periodStart": "this_month"} / {"$periodEnd": …} / {"$now": true}   -> dates inside expressions
 * Plain "YYYY-MM-DD" strings in conditions become dates (stored dates never match strings).
 */
import type { Document } from 'mongodb';
import { ToolInputError, type QueryEngine } from '../analytics/engine.js';
import { DATE_TOKENS_HELP, describePeriod, resolvePeriod, type Period } from '../semantic/dates.js';

export interface ExpandContext {
  engine: QueryEngine;
  now: Date;
  notes: string[];
  periods: Period[];
  people: string[];
  codes: string[];
}

const isObj = (v: unknown): v is Document => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date) && !('_bsontype' in v);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z?)?$/;

export function periodOf(v: unknown, now: Date): Period {
  if (Array.isArray(v)) {
    const a = resolvePeriod(String(v[0]), now); const b = resolvePeriod(String(v[1] ?? v[0]), now);
    if (!a || !b) throw new ToolInputError(`"${JSON.stringify(v)}" is not a date range. Use ["YYYY-MM-DD","YYYY-MM-DD"] or a token: ${DATE_TOKENS_HELP}.`);
    return { start: a.start, end: b.end };
  }
  const p = resolvePeriod(String(v), now);
  if (!p) throw new ToolInputError(`"${String(v)}" is not a date token. Tokens: ${DATE_TOKENS_HELP}, or a range ["YYYY-MM-DD","YYYY-MM-DD"].`);
  return p;
}

export async function expand(v: unknown, ctx: ExpandContext): Promise<unknown> {
  if (Array.isArray(v)) return Promise.all(v.map((x) => expand(x, ctx)));
  if (typeof v === 'string') return ISO_DAY.test(v) ? new Date(v.length === 10 ? `${v}T00:00:00Z` : v) : v;
  if (!isObj(v)) return v;

  const keys = Object.keys(v);
  if (keys.length === 1) {
    const k = keys[0] as string; const x = v[k];
    if ((k === '$user' || k === '$task') && typeof x !== 'string') {
      throw new ToolInputError(`${k} takes one value as text, e.g. {"${k}": "${k === '$task' ? 'RD-652' : 'Ajay Chauhan'}"}; for several use {"$in": [{"${k}": "A"}, {"${k}": "B"}]}.`);
    }
    switch (k) {
      case '$user': {
        const u = await ctx.engine.findOneUser(String(x)); // ClarifyError when several people match
        ctx.people.push(String(x));
        if (u.name.toLowerCase() !== String(x).toLowerCase()) ctx.notes.push(`"${String(x)}" = ${u.name}`);
        return u.id;
      }
      case '$task': ctx.codes.push(String(x).toUpperCase()); return ctx.engine.findTask(String(x));
      case '$inPeriod': { const p = periodOf(x, ctx.now); ctx.periods.push(p); return { $gte: p.start, $lt: p.end }; }
      case '$periodStart': { const p = periodOf(x, ctx.now); ctx.periods.push(p); return p.start; }
      case '$periodEnd': { const p = periodOf(x, ctx.now); ctx.periods.push(p); return p.end; }
      case '$now': return ctx.now;
      default: break;
    }
  }
  const out: Document = {};
  for (const [k, x] of Object.entries(v)) out[k] = await expand(x, ctx);
  return out;
}

export const describeRange = (p: Period): string => describePeriod(p);
