/**
 * "Same answer": two forms are equivalent when running them gives the same result, whatever slots they used to get
 * there (tms-21: `developer_summary` vs `total` on the R&D Submitted page). Both forms are run by the production
 * checks and pipelines (checkForm + runMetric, recordCards), one right after the other, so the data is the same.
 *
 * The canonical result is a string: counts and measures for a count, label -> count for groups, the total and the
 * set of shown rows for a list, the cards for records, the intent for anything that is not answered with data, and
 * the error class for a form the checks reject.
 */
import { recordRefs, type Context } from '../src/ask.js';
import { runMetric, type MetricResult, type Totals } from '../src/metrics/run.js';
import { recordCards } from '../src/records.js';
import { ClarifyError, UnknownValueError } from '../src/refs.js';
import { checkForm, FormProblem } from '../src/understand/check.js';
import type { Form } from '../src/understand/form.js';
import type { Hints } from '../src/understand/hints.js';

const sortedJson = (o: Record<string, unknown>): string => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b))));
const totals = (t: Totals): string => `${t.rows}|${t.distinct ?? ''}|${sortedJson(t.measures)}`;

export function canonicalResult(r: MetricResult): string {
  if (r.kind === 'count') return `count:${totals(r)}`;
  if (r.kind === 'groups') return `groups:${r.groups.map((g) => `${g.label}=${totals(g)}`).sort().join(';')}`;
  return `list:${totals(r.total)}:${r.rows.map((row) => sortedJson(row)).sort().join(';')}`;
}

/** The canonical result of answering `form` for `question` (no model). Hints fill empty records, as in ask.ts. */
export async function resultKey(ctx: Context, form: Form, question: string, hints?: Hints): Promise<string> {
  try {
    if (form.intent === 'metric') {
      const q = await checkForm(form, ctx.refs, question);
      return canonicalResult((await runMetric(ctx.db, ctx.refs, q)).result);
    }
    if (form.intent === 'record') {
      const cards = await recordCards(ctx.db, ctx.refs, recordRefs(form, hints));
      return `record:${cards.map((c) => JSON.stringify(c)).sort().join(';')}`;
    }
    return `intent:${form.intent}`;
  } catch (e) {
    if (e instanceof FormProblem) return 'rejected';
    if (e instanceof ClarifyError || e instanceof UnknownValueError) return 'clarify';
    return `error:${e instanceof Error ? e.message : String(e)}`;
  }
}
