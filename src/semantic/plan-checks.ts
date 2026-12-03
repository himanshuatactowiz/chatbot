/**
 * Checks on a plan after the model wrote it and before anything runs. Each one turns a mistake seen in the chat logs
 * into a general rule (not a rule per question):
 *
 * - groundingProblem: every project code / person the plan filters on must come from the question or the previous
 *   answer. (3 Dec: "how many open tasks are there" was answered by counting RD-655 and OPS-276, the codes used as
 *   illustrations in the planner's own rules.)
 * - missedTermProblem: a defined business term the question uses must be used as {"$term": …}, or its exact filter.
 *   (3 Dec: "how many domains are open" wrote status != Terminated by hand and dropped "not submitted".)
 * - showBothCounts: a question about tasks answered with a count of domains also gets the number of distinct tasks
 *   (the rule the dashboard numbers need; the model forgets it).
 */
import type { Document } from 'mongodb';
import type { Glossary, Term } from './glossary.js';
import { normalize } from './glossary.js';
import type { Plan } from './spec.js';

const isObj = (v: unknown): v is Document => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);

/** Every {"$task": x} / {"$user": x} argument in the plan, plus task / person entities. */
function namedThings(plan: Plan): { macro: '$task' | '$user'; value: string }[] {
  const out: { macro: '$task' | '$user'; value: string }[] = [];
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (!isObj(x)) return;
    for (const [k, v] of Object.entries(x)) {
      if ((k === '$task' || k === '$user') && (typeof v === 'string' || Array.isArray(v) || isObj(v))) {
        const vals = typeof v === 'string' ? [v] : Array.isArray(v) ? v : Array.isArray(v['$in']) ? v['$in'] as unknown[] : [];
        for (const s of vals) if (typeof s === 'string') out.push({ macro: k, value: s });
      } else walk(v);
    }
  };
  for (const q of plan.queries ?? []) walk(q.pipeline);
  for (const e of plan.entities ?? []) {
    if (e.kind === 'task') out.push({ macro: '$task', value: e.key });
    if (e.kind === 'user') out.push({ macro: '$user', value: e.key });
  }
  return out;
}

const compact = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** True when the user (question or previous answer) actually named this task / person. */
function grounded(macro: '$task' | '$user', value: string, text: string): boolean {
  if (macro === '$task') {
    const code = compact(value);
    // "RD-655", "rd 655", "rd655", or the same code inside the previous answer's queries.
    return code.length > 0 && compact(text).includes(code);
  }
  const words = normalize(text);
  // A person: any name word of 3+ letters the user wrote ("ajay" for "Ajay Chauhan").
  return normalize(value).trim().split(' ').some((w) => w.length >= 3 && words.includes(` ${w} `));
}

/** A problem message when the plan names a task or person the user did not; else undefined. */
export function groundingProblem(plan: Plan, question: string, previous = ''): string | undefined {
  const text = `${question}\n${previous}`;
  const bad = [...new Set(namedThings(plan).filter((n) => !grounded(n.macro, n.value, text)).map((n) => `${n.macro} "${n.value}"`))];
  if (!bad.length) return undefined;
  return `The plan filters on ${bad.join(', ')}, which the user did not name. Only use a project code or person that appears `
    + 'in the question (or the previous answer); for a question about all tasks / domains / people, filter on the condition '
    + 'the question describes instead (a defined term, a status, a date…).';
}

/**
 * The defined terms the question names, longest phrase first, each piece of the question used once ("not feasible"
 * is one term, not also "feasible"). Terms whose stages filter nothing ("total") are left out.
 */
export function namedTerms(glossary: Glossary, question: string): Term[] {
  let q = normalize(question);
  const phrases = glossary.terms()
    .filter((t) => t.stages?.length && !(t.stages.length === 1 && isObj(t.stages[0]?.['$match']) && !Object.keys(t.stages[0]['$match'] as Document).length))
    .flatMap((t) => [t.term, ...t.aliases].map((p) => ({ t, p: normalize(p) })))
    .filter((x) => x.p.trim())
    .sort((a, b) => b.p.length - a.p.length);
  const out: Term[] = [];
  for (const { t, p } of phrases) {
    if (!q.includes(p)) continue;
    q = q.replace(p, ' | ');
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const strings = (x: unknown): string[] =>
  typeof x === 'string' ? [x] : Array.isArray(x) ? x.flatMap(strings) : isObj(x) ? Object.values(x).flatMap(strings) : [];

/** The pipeline names the term: {"$term": …} (by name or alias), as a stage or inside $match. */
function usesTerm(glossary: Glossary, pipeline: Document[], t: Term): boolean {
  const named = (v: unknown): boolean => typeof v === 'string' && glossary.find(v)?.term === t.term;
  return pipeline.some((s) => named(s['$term']) || (isObj(s['$match']) && named(s['$match']['$term'])));
}

/**
 * The pipeline writes its own version of the term's filter: it filters a field the term defines with a different
 * value that the user did not write ("open" -> status {"$ne": "Terminated"}). A plan that computes the term inside a
 * $group, or filters a value the user named ("QA pending" -> status "QA Pending"), is not a rewrite. Only terms made
 * of $match stages are judged.
 */
function rewritesTerm(pipeline: Document[], t: Term, question: string): boolean {
  const stages = t.stages ?? [];
  if (!stages.length || !stages.every((s) => isObj(s['$match']))) return false;
  const want = Object.assign({}, ...stages.map((s) => s['$match'] as Document)) as Document;
  const have = Object.assign({}, ...pipeline.filter((s) => isObj(s['$match'])).map((s) => s['$match'] as Document)) as Document;
  const q = normalize(question);
  const userNamed = (v: unknown): boolean => strings(v).some((x) => x.trim().length > 2 && q.includes(normalize(x)));
  return Object.entries(want).some(([k, v]) => k in have && !same(have[k], v) && !userNamed(have[k]));
}

/** A problem message when a data plan replaces a defined term the question uses with its own filter; else undefined. */
export function missedTermProblem(glossary: Glossary, plan: Plan, question: string): string | undefined {
  if (plan.route !== 'data' || !plan.queries.length) return undefined;
  const declined = new Set((plan.termsNotUsed ?? []).map((x) => normalize(x.term)));
  const missed = namedTerms(glossary, question).filter((t) =>
    !declined.has(normalize(t.term))
    && !plan.queries.some((q) => usesTerm(glossary, q.pipeline as Document[], t))
    && plan.queries.some((q) => q.collection === t.collection && rewritesTerm(q.pipeline as Document[], t, question)));
  if (!missed.length) return undefined;
  return missed.map((t) => `The question uses the defined term "${t.term}" (${t.meaning}) but the plan does not use it: `
    + `start the ${t.collection} query with {"$term": "${t.term}"} instead of writing that filter yourself, then add the other conditions.`).join(' ');
}

const TASK_WORD = /\b(task|tasks|project|projects)\b/i;
const DOMAIN_WORD = /\b(domain|domains|website|websites|site|sites|platform|platforms|url|urls)\b/i;
/** Stages after which a row is no longer one domain. */
const RESHAPES = new Set(['$group', '$unwind', '$bucket', '$bucketAuto', '$facet', '$replaceRoot', '$replaceWith', '$sortByCount']);

/**
 * "How many tasks …" counted on domains: replace the final {"$count": …} with the domain count AND the number of
 * distinct tasks those domains belong to (the TMS dashboard counts domain rows; people say "task" for both).
 * Returns the plan unchanged when the question also says domains / websites, or the query already groups.
 */
export function showBothCounts(plan: Plan, question: string): Plan {
  if (plan.route !== 'data' || !TASK_WORD.test(question) || DOMAIN_WORD.test(question)) return plan;
  let changed = false;
  const queries = plan.queries.map((q) => {
    const p = q.pipeline as Document[];
    const last = p[p.length - 1];
    if (q.collection !== 'domains' || !last || !('$count' in last) || p.some((s) => Object.keys(s).some((k) => RESHAPES.has(k)))) return q;
    changed = true;
    return {
      ...q,
      purpose: `${q.purpose} (domains, and the number of distinct tasks they belong to)`,
      pipeline: [
        ...p.slice(0, -1),
        { $group: { _id: null, domains: { $sum: 1 }, tasks: { $addToSet: '$taskId' } } },
        { $project: { _id: 0, domains: 1, tasks: { $size: '$tasks' } } },
      ],
    };
  });
  return changed ? { ...plan, queries } : plan;
}
