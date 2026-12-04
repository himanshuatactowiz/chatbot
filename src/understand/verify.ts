/**
 * Quote-based verification of the form the model filled, before it is checked against MongoDB.
 *
 * One generic rule replaces the old word-list clean-up: every value in the form must quote words from the question
 * (or the previous question, for follow-ups) as evidence. Any value whose quote is not in the question (allowing
 * typos via similarity >= 0.85) is removed. If hints recognised a code, website, person, date or enum value that the
 * form ignores, a FormProblem is returned so ask.ts can run one repair call.
 */
import { dimsOf, getMetric } from '../metrics/catalog.js';
import { DATE_FIELDS, DIMENSIONS, ROLES } from '../metrics/dimensions.js';
import { similarity, siteKey } from '../refs.js';
import type { Form } from './form.js';
import type { Hints } from './hints.js';
import { datesIn, resolvePeriod } from './periods.js';

type Filter = Form['filters'][number];

const compact = (s: string): string => s.toLowerCase().replace(/[^a-z0-9&]/g, '');
const wordsOf = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9&-]+/).filter(Boolean);

/**
 * True when `quote` appears in `question` (or `previousQuestion` for follow-ups), ignoring case, whitespace and
 * punctuation, with similarity >= 0.85 over a sliding window (or word-by-word for non-contiguous quotes like
 * "tasks completed" from "tasks are completed") so typos and omitted filler words still count.
 */
export function quoteIn(quote: string, question: string, previousQuestion?: string): boolean {
  const needle = compact(quote);
  if (!needle) return false;
  const qWords = wordsOf(quote).map(compact).filter(Boolean);
  for (const text of previousQuestion ? [question, previousQuestion] : [question]) {
    const hay = compact(text);
    if (!hay) continue;
    if (hay.includes(needle)) return true;
    if (needle.length >= 2) {
      const minW = Math.max(2, needle.length - 1);
      const maxW = Math.min(hay.length, needle.length + 1);
      for (let w = minW; w <= maxW; w++) {
        for (let i = 0; i <= hay.length - w; i++) {
          if (similarity(hay.slice(i, i + w), needle) >= 0.85) return true;
        }
      }
    }
    if (qWords.length >= 2) {
      const tWords = wordsOf(text).map(compact).filter(Boolean);
      const allMatch = qWords.every((qw) => tWords.some((tw) => (qw.length <= 3 ? tw === qw : similarity(tw, qw) >= 0.85)));
      if (allMatch) return true;
    }
  }
  return false;
}

const SUBJECT_WORDS = /\b(domains?|tasks?|websites?|sites?|projects?|records?|everything|overall|whole|all)\b/i;
const FOLLOW_UP_WORDS = /^\s*(and|what about|how about|also|now|then|same)\b|\b(them|those|these|of them|out of)\b/i;

/** A question that leans on the previous one: it starts like a follow-up or names no subject of its own. */
export const isFollowUp = (question: string): boolean => FOLLOW_UP_WORDS.test(question) || !SUBJECT_WORDS.test(question);

const DEPARTMENT_WORDS = /\b(department|dept|team)\b/i;

/**
 * "R&D" on a domain question means R&D work (filter rndWork = yes: an R&D task, in R&D, or moved to R&D), not
 * department R&D, in two cases:
 *  - department = R&D when the question never says department / dept / team ("terminated r&d domains");
 *  - status = in-R&D next to a metric that sets another status ("domains in rnd that are terminated"): a domain
 *    has one status, so "in R&D" there means its R&D work, not its status.
 */
function rndAsWork(x: Filter, question: string, prevQ: string | undefined, otherStatusMetric: boolean): boolean {
  if ((x.op ?? 'eq') !== 'eq') return false;
  const v = compact(x.value);
  if (x.field === 'department' && v === 'r&d') return !DEPARTMENT_WORDS.test(`${question} ${prevQ ?? ''}`);
  if (x.field === 'status' && v === 'inr&d') return otherStatusMetric;
  return false;
}

/** Words that name a role, not a person: "assigned to QA", "domains of the TL". Value -> the stored role. */
const ROLE_WORDS: Record<string, string> = Object.fromEntries([
  ...ROLES.flatMap((r) => [[compact(r), r], [`${compact(r)}s`, r]]),
  ['qateam', 'QA'], ['qaperson', 'QA'], ['qapeople', 'QA'], ['qareviewer', 'QA'], ['qamember', 'QA'],
  ['teamlead', 'TL'], ['teamleader', 'TL'], ['developers', 'Developer'], ['dev', 'Developer'], ['devs', 'Developer'],
]);
export const roleOf = (value: string): string | undefined => ROLE_WORDS[compact(value)];

export interface Verified { form: Form; fixes: string[]; problem?: string }

export function verifyForm(raw: Form, question: string, hints: Hints, previous?: Form, previousQuestion?: string): Verified {
  const f: Form = structuredClone(raw);
  const fixes: string[] = [];
  let roleProblem: string | undefined;
  const prevQ = previousQuestion;

  const same = (k: 'metric' | 'period' | 'from' | 'to' | 'groupBy' | 'timeBucket' | 'dateField'): boolean => Boolean(previous && f[k] && previous[k] === f[k]);
  const inPreviousFilter = (x: Filter): boolean => Boolean(previous?.filters.some((p) => p.field === x.field && (p.op ?? 'eq') === (x.op ?? 'eq') && compact(p.value) === compact(x.value)));
  const inPreviousRecord = (r: Form['records'][number]): boolean => Boolean(previous?.records.some((p) => p.kind === r.kind && compact(p.key) === compact(r.key)));

  // 1. Records: each record must quote the question (or come from the previous form).
  if (f.records.length) {
    const keptRecs: Form['records'] = [];
    for (const r of f.records) {
      if (inPreviousRecord(r) || quoteIn(r.quote, question, prevQ)) keptRecs.push(r);
      else fixes.push(`dropped record ${r.kind}="${r.key}" (quote "${r.quote}" not in question)`);
    }
    f.records = keptRecs;
  }

  if (f.intent === 'metric') {
    f.records = [];

    // 2. Metric quote check (unless carried over unchanged from previous form).
    if (f.metric && !same('metric') && !quoteIn(f.metricQuote, question, prevQ)) {
      fixes.push(`dropped metric "${f.metric}" (quote "${f.metricQuote}" not in question)`);
      f.metric = '';
      f.metricQuote = '';
    }

    const metric = getMetric(f.metric);
    const dims = metric ? dimsOf(metric) : {};
    const countsDomains = metric?.collection === 'domains';

    // 3. Filters: each filter must quote the question (or come from previous form).
    const setsStatus = Boolean(metric?.stages.some((s) => '$match' in s && typeof s['$match'] === 'object' && s['$match'] !== null && 'status' in s['$match']));
    const keptFilters: Filter[] = [];
    for (const x of f.filters) {
      if (!x.value.trim()) continue;
      if (countsDomains && dims['rndWork'] && rndAsWork(x, question, prevQ, Boolean(setsStatus && metric?.id !== 'in_rnd'))) {
        fixes.push(`filter ${x.field}="${x.value}" -> rndWork=yes (R&D here means R&D work)`);
        keptFilters.push({ field: 'rndWork', value: 'yes', quote: x.quote, op: 'eq' });
        continue;
      }
      const role = dims[x.field]?.kind === 'user' ? roleOf(x.value) : undefined;
      if (role) {
        // "assigned to QA": QA is a role, not a person's name.
        if (!inPreviousFilter(x) && !quoteIn(x.quote, question, prevQ)) {
          fixes.push(`dropped filter ${x.field}="${x.value}" (quote "${x.quote}" not in question)`);
        } else if (role === 'QA' && countsDomains && dims['qaPersonAssigned']) {
          fixes.push(`filter ${x.field}="${x.value}" -> qaPersonAssigned=yes (QA is a role, not a person)`);
          keptFilters.push({ field: 'qaPersonAssigned', value: 'yes', quote: x.quote, op: 'eq' });
        } else {
          // Which role filter is meant ("who reports to the TL" is not "who is a TL") is the model's to fix.
          roleProblem ??= `"${x.value}" is a role, not a person's name: do not put it in the ${x.field} filter.${dims['role'] ? ' Use the role filter if the question asks for people with that role, or leave it out.' : ' Leave it out.'}`;
          keptFilters.push(x);
        }
        continue;
      }
      if (x.field === 'status' && setsStatus) {
        fixes.push(`dropped redundant filter status="${x.value}" (${metric?.label ?? f.metric} already sets status)`);
        continue;
      }
      if (inPreviousFilter(x)) { keptFilters.push(x); continue; }
      if (!quoteIn(x.quote, question, prevQ)) {
        fixes.push(`dropped filter ${x.field}="${x.value}" (quote "${x.quote}" not in question)`);
        continue;
      }
      const dim = dims[x.field];
      // For person / task filters, keep only the words that appear in the quote so partial names ("Ajay") ask instead of guessing.
      if (dim && (dim.kind === 'user' || dim.kind === 'task')) {
        const qWords = new Set(wordsOf(x.quote));
        const words = x.value.trim().split(/\s+/).filter((w) => qWords.has(w.toLowerCase().replace(/[^a-z0-9&-]/g, '')));
        const value = words.join(' ') || x.quote.trim();
        if (value !== x.value.trim()) fixes.push(`filter ${x.field} "${x.value}" -> "${value}" (from quote)`);
        keptFilters.push({ ...x, value });
        continue;
      }
      keptFilters.push(x);
    }
    // 3b. A follow-up keeps the previous computed filters ("how many are terminated" after an R&D domains question).
    if (countsDomains && previous && isFollowUp(question)) {
      for (const p of previous.filters) {
        if (dims[p.field]?.compute && !keptFilters.some((x) => x.field === p.field)) {
          fixes.push(`kept filter ${p.field}="${p.value}" from the previous question`);
          keptFilters.push(p);
        }
      }
    }
    const seen = new Set<string>();
    f.filters = keptFilters.filter((x) => {
      const k = `${x.field}=${compact(x.value)}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });

    // 4. Period: must quote the question (or come from previous form); drive resolution from quote if needed.
    const carriedPeriod = same('period') && same('from') && same('to');
    if ((f.period || f.from || f.to) && !carriedPeriod) {
      if (!quoteIn(f.periodQuote, question, prevQ)) {
        fixes.push(`dropped period "${f.period || `${f.from}..${f.to}`}" (quote "${f.periodQuote}" not in question)`);
        f.period = ''; f.from = ''; f.to = ''; f.periodQuote = '';
      } else {
        const qDates = datesIn(f.periodQuote);
        if (f.from || f.to) {
          f.period = '';
        } else if (f.period && !resolvePeriod(f.period)) {
          if (qDates.length >= 2) { const sorted = [...qDates].sort(); f.from = sorted[0]!; f.to = sorted[sorted.length - 1]!; f.period = ''; }
          else if (qDates.length === 1) { f.period = qDates[0]!; }
          else if (resolvePeriod(f.periodQuote)) { f.period = f.periodQuote.trim(); }
          else { fixes.push(`dropped invalid period "${f.period}"`); f.period = ''; }
        }
      }
    }
    const hasPeriod = Boolean(f.period || f.from || f.to);
    if (!hasPeriod) {
      if (f.dateField) fixes.push(`dropped dateField "${f.dateField}" (no period)`);
      f.dateField = '';
    } else if (metric && f.dateField && (f.dateField === metric.defaultDate || !DATE_FIELDS[metric.collection][f.dateField])) {
      f.dateField = '';
    }

    // 5. Group-by / timeBucket / aggregates / having: must quote the question (or come from previous form).
    if ((f.groupBy || f.timeBucket) && !(same('groupBy') && same('timeBucket')) && !quoteIn(f.groupByQuote, question, prevQ)) {
      if (f.groupBy) fixes.push(`dropped groupBy "${f.groupBy}" (quote "${f.groupByQuote}" not in question)`);
      if (f.timeBucket) fixes.push(`dropped timeBucket "${f.timeBucket}" (quote "${f.groupByQuote}" not in question)`);
      f.groupBy = ''; f.groupByExtra = []; f.timeBucket = ''; f.groupByQuote = ''; f.limit = 0;
    }
    if (f.aggregates.length) {
      f.aggregates = f.aggregates.filter((a) => {
        if (quoteIn(a.quote, question, prevQ)) return true;
        fixes.push(`dropped aggregate ${a.fn}(${a.field}) (quote "${a.quote}" not in question)`);
        return false;
      });
    }
    if (f.having.length) {
      f.having = f.having.filter((h) => {
        if (quoteIn(h.quote, question, prevQ)) return true;
        fixes.push(`dropped having ${h.metric} ${h.op} ${h.value} (quote "${h.quote}" not in question)`);
        return false;
      });
    }
  }

  // 6. Recognised items in hints must be used somewhere in the form.
  const problem = roleProblem ?? checkHintsUsed(f, hints);
  return problem ? { form: f, fixes, problem } : { form: f, fixes };
}

function checkHintsUsed(f: Form, hints: Hints): string | undefined {
  if (f.intent === 'clarify') return undefined;

  for (const code of hints.codes) {
    const used = f.records.some((r) => r.kind === 'task' && compact(r.key) === compact(code))
      || f.filters.some((x) => x.field === 'project' && compact(x.value) === compact(code));
    if (!used) return `The question names ${code}, but your form doesn't use it. Add it as a filter or record.`;
  }

  for (const site of hints.sites) {
    const key = siteKey(site);
    const used = f.records.some((r) => r.kind === 'domain' && siteKey(r.key) === key)
      || f.filters.some((x) => siteKey(x.value) === key);
    if (!used) return `The question names ${site}, but your form doesn't use it. Add it as a filter or record.`;
  }

  if (f.intent === 'unsupported') return undefined;

  if (hints.people.length) {
    const userFields = new Set(Object.values(DIMENSIONS).flatMap((g) => Object.entries(g).filter(([, d]) => d.kind === 'user').map(([k]) => k)));
    const usedWords = new Set([
      ...f.filters.filter((x) => userFields.has(x.field)).flatMap((x) => wordsOf(x.value)),
      ...f.records.filter((r) => r.kind === 'user').flatMap((r) => wordsOf(r.key)),
    ]);
    const anyUsed = hints.people.some((name) => wordsOf(name).some((w) => usedWords.has(w)));
    if (!anyUsed) return `The question names ${hints.people[0]}, but your form doesn't use it. Add it as a filter or record.`;
  }

  if (f.intent === 'metric') {
    if (hints.dates.length && !f.period && !f.from && !f.to) {
      return `The question names ${hints.dates.join(', ')}, but your form has no period. Set period or from/to.`;
    }
    const usedText = [
      f.metricQuote, f.groupBy, f.groupByQuote,
      ...f.filters.flatMap((x) => [x.field, x.value, x.quote]),
    ].join(' ');
    for (const e of hints.enums) {
      const used = f.filters.some((x) => x.field === e.field && compact(x.value) === compact(e.value))
        || f.groupBy === e.field
        || quoteIn(e.matched, usedText);
      if (!used) return `The question names "${e.matched}" (${e.field}=${e.value}), but your form doesn't use it. Add it as a filter or reflect it in the metric/groupBy.`;
    }
  }

  return undefined;
}
