/**
 * Understanding accuracy, measured on the production path: every case question goes through understandQuestion
 * (src/ask.ts: hints -> model -> verify -> checks, a failed check asks), exactly as ask() runs it. Needs Ollama and MongoDB.
 *
 * Scores, per bucket (split: tuned / heldout / paraphrase):
 *   form exact    every compared slot equals the expected form (tests/form-compare.ts)
 *   same answer   running the expected and the filled form gives the same result (tests/result-compare.ts), or
 *                 the filled form is one of the case's alsoAccept forms
 *   refused       the form failed the checks and nothing close could be offered ("I couldn't match…")
 *   clarified     the bot asked the user (ambiguous person, unknown value)
 *   error         an exception or timeout
 *   silent wrong  answered with data, and the result differs from the expected one (must never go up)
 *   latency       seconds per question (p50 / p90), model calls per question, Ollama's per-call timings
 *
 * Where each miss comes from (stage), so a change can be aimed at the step that fails:
 *   read          the reading itself was wrong: kind, list/count, grouping, period, ranking (they come from it directly)
 *   retrieval     the expected metric or filter was never offered to the pick (read lost it or match ranked it out)
 *   pick          it was offered and the model chose something else
 *   verify        everything was offered and chosen, the code built a different form
 * and two rates: metric offered (recall of read + match) and metric picked when offered (precision of the pick).
 *
 * Examples (src/understand/examples.ts) are tuned cases: the case under test, and any case with the same question, is
 * never shown as its own example (leave-one-out), so the tuned score is not a memory test.
 *
 * The report starts with a header (config, model digests, git commit, case-file hashes, `now`) so two reports can be
 * compared, and is written as text and JSON to logs/forms/.
 *
 *   npx tsx tests/forms.ts            all cases
 *   npx tsx tests/forms.ts tms core   cases whose id or question contains one of these words
 */
import 'dotenv/config';
import { execSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { understandQuestion, type Context, type Understood } from '../src/ask.js';
import { CONFIG_PATH, loadConfig } from '../src/config.js';
import { closeDb, connectDb } from '../src/db.js';
import { checkOllama, modelInfo, type CallTiming } from '../src/llm.js';
import { Refs } from '../src/refs.js';
import { compactForm, FormSchema, type Form } from '../src/understand/form.js';
import { baseFor } from '../src/understand/match.js';
import { candidateKey, pickMetrics } from '../src/understand/understand.js';
import { CASES_FILE, casesHash, loadCases, SPLITS, type Split } from './cases.js';
import { FORM_FIELDS as FIELDS, resolveRecordKeys, wrongFields } from './form-compare.js';
import { resultKey } from './result-compare.js';

process.env['NO_QUERY_LOG'] = '1';
const args = process.argv.slice(2);
const allowDirty = args.includes('--allow-dirty');
const filter = args.filter((a) => !a.startsWith('--')).map((a) => a.toLowerCase());
const cases = loadCases().filter((c) => c.form && (!filter.length || filter.some((f) => `${c.id} ${c.q}`.toLowerCase().includes(f))));

const git = (args: string): string => { try { return execSync(`git ${args}`, { encoding: 'utf8' }).trim(); } catch { return 'unknown'; } };
// A full run is a baseline other runs are compared with: it must be reproducible from a commit.
if (!filter.length && !allowDirty && git('status --porcelain') !== '') {
  console.error('The working tree has uncommitted changes: commit them first, so this report can be reproduced (or pass --allow-dirty).');
  process.exit(1);
}

const now = new Date();
const cfg = loadConfig();
const missing = await checkOllama(cfg);
if (missing.length) {
  // A report full of errors is not a baseline: stop before measuring anything.
  console.error(missing.join('\n'));
  process.exit(1);
}
const models = await modelInfo(cfg);
const db = await connectDb();
const refs = new Refs(db);
const ctx: Context = { db, refs, docs: () => [] };

mkdirSync('logs/forms', { recursive: true });
const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
const out = `logs/forms/${stamp}.txt`;
const say = (s: string): void => { console.log(s); appendFileSync(out, `${s}\n`, 'utf8'); };

const short = (digest: string): string => (/^[0-9a-f]{64}$/.test(digest) ? digest.slice(0, 12) : digest);
const header = {
  date: now.toISOString(),
  now: now.toISOString(),
  config: { path: CONFIG_PATH, exists: existsSync(CONFIG_PATH) },
  chatModel: cfg.chatModel, chatDigest: models.chatDigest,
  embedModel: cfg.embedModel, embedDigest: models.embedDigest,
  baseUrl: cfg.baseUrl,
  git: { sha: git('rev-parse HEAD'), dirty: git('status --porcelain') !== '' },
  node: process.version,
  caseFile: { file: CASES_FILE, sha256: casesHash() },
  filter,
  cases: cases.length,
};
say(`forms report ${header.date}`);
say(`config     ${header.config.path}${header.config.exists ? '' : ' (MISSING)'}`);
say(`chat model ${header.chatModel} @ ${short(header.chatDigest)}   embed ${header.embedModel} @ ${short(header.embedDigest)}   ${header.baseUrl}`);
say(`git        ${header.git.sha.slice(0, 10)}${header.git.dirty ? ' (dirty)' : ''}   node ${header.node}   now ${header.now}`);
say(`cases      ${header.caseFile.file} sha256 ${header.caseFile.sha256.slice(0, 16)}`);
say(`${cases.length} cases${filter.length ? ` (filter: ${filter.join(' ')})` : ''}\n`);

type Outcome = Understood['outcome'] | 'error';
interface CaseOutcome {
  id: string; split: Split; q: string;
  outcome: Outcome; exact: boolean; sameAnswer: boolean | 'n/a'; silentWrong: boolean; wrong: string[];
  want: Record<string, unknown>; got?: Record<string, unknown>; problems: string[]; fixes: string[];
  seconds: number; calls: CallTiming[]; error?: string;
  /** Why it came out this way: what the model read, the candidates code found per item, and each choice the model made. */
  reading?: Understood['reading']; items?: { n: number; text: string; candidates: string[] }[]; choices?: Understood['choices'];
  /** The step a miss comes from (see the file comment), whether the expected metric was offered, the examples shown. */
  stage?: Stage; metricOffered?: boolean; examples?: string[]; votes?: [number, number];
}
type Stage = 'read' | 'retrieval' | 'pick' | 'verify' | 'error';

const loose = (x: string): string => x.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The metric ids the pick could choose for this understanding (as understand.ts offers them). */
function offeredMetrics(q: string, u: Understood): string[] {
  if (!u.matched || !u.reading) return [];
  return pickMetrics({ question: q, reading: u.reading, matched: u.matched }, baseFor(u.matched));
}

/** Could the pick have produced this filter: a candidate of some item is that value, or that field (value typed in)? */
function filterOffered(u: Understood, f: Form['filters'][number]): boolean {
  return (u.matched?.items ?? []).some((i) => i.candidates.some((c) =>
    c.entry.id === f.field && (c.entry.kind === 'field' || (c.entry.kind === 'value' && loose(c.entry.value ?? '') === loose(f.value)))));
}

/** The step a miss comes from. */
function stageOf(want: Form, got: Form | undefined, wrong: string[], u: Understood | undefined, q: string): Stage | undefined {
  if (!u || !got) return 'error';
  if (!wrong.length && u.outcome === 'ok') return undefined;
  if (wrong.includes('intent') || wrong.includes('records')) return 'read';
  if (want.intent !== 'metric') return 'read';
  const offered = offeredMetrics(q, u);
  const missing = want.filters.filter((f) => !got.filters.some((g) => g.field === f.field && loose(g.value) === loose(f.value)));
  if (wrong.includes('metric') && !offered.includes(want.metric)) return 'retrieval';
  if (wrong.includes('filters') && missing.some((f) => !filterOffered(u, f))) return 'retrieval';
  if (wrong.includes('metric') || wrong.includes('filters')) return 'pick';
  if (wrong.some((w) => ['groupBy', 'show', 'sortBy', 'limit', 'period'].includes(w))) return 'read';
  return u.outcome === 'ok' ? 'verify' : 'pick';
}
const results: CaseOutcome[] = [];

for (const c of cases) {
  const want = await resolveRecordKeys(FormSchema.parse(c.form), (t) => refs.findSites(t));
  const started = Date.now();
  let u: Understood | undefined;
  let error: string | undefined;
  try {
    const same = loose(c.q);
    u = await understandQuestion(ctx, c.q, { skipExample: (e) => e.id === c.id || loose(e.q) === same });
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const seconds = (Date.now() - started) / 1000;
  const outcome: Outcome = u ? u.outcome : 'error';
  let got: Form | undefined;
  let wrong: string[] = [];
  let sameAnswer: boolean | 'n/a' = 'n/a';
  if (u) {
    got = await resolveRecordKeys(u.form, (t) => refs.findSites(t));
    wrong = wrongFields(want, got, now);
    if (outcome === 'ok') {
      const accepted = (c.alsoAccept ?? []).map((f) => FormSchema.parse(f));
      sameAnswer = accepted.some((f) => !wrongFields(f, got as Form, now).length)
        || (await resultKey(ctx, want, c.q)) === (await resultKey(ctx, got, c.q, u.hints));
    }
  }
  const exact = outcome === 'ok' && !wrong.length;
  const stage = exact ? undefined : stageOf(want, got, wrong, u, c.q);
  const metricOffered = u && want.intent === 'metric' && want.metric ? offeredMetrics(c.q, u).includes(want.metric) || u.form.metric === want.metric : undefined;
  const answeredWithData = outcome === 'ok' && (got?.intent === 'metric' || got?.intent === 'record');
  const r: CaseOutcome = {
    id: c.id, split: c.split, q: c.q, outcome, exact, sameAnswer, silentWrong: answeredWithData && sameAnswer === false, wrong,
    want: compactForm(want), ...(got ? { got: compactForm(got) } : {}), problems: u?.problems ?? [], fixes: u?.fixes ?? [],
    seconds, calls: u?.calls ?? [], ...(error ? { error } : {}),
    ...(u?.reading ? { reading: u.reading } : {}),
    ...(u?.matched ? { items: u.matched.items.map((i) => ({ n: i.n, text: i.text, candidates: i.candidates.map((x) => `${candidateKey(x.entry)} ${x.score.toFixed(3)}`) })) } : {}),
    ...(u?.choices.length ? { choices: u.choices } : {}),
    ...(stage ? { stage } : {}), ...(metricOffered !== undefined ? { metricOffered } : {}),
    ...(u?.examples.length ? { examples: u.examples.map((e) => `${e.example.id} ${e.score.toFixed(3)}`) } : {}),
    ...(u?.votes ? { votes: u.votes } : {}),
  };
  results.push(r);
  const tag = exact ? 'OK   ' : r.silentWrong ? 'WRONG' : outcome === 'ok' ? (sameAnswer === true ? 'SAME ' : 'MISS ') : outcome.toUpperCase().padEnd(5).slice(0, 5);
  const detail = exact ? '' : [
    wrong.length ? `      wrong: ${wrong.join(', ')}${stage ? `   (stage: ${stage})` : ''}` : '',
    `      want ${JSON.stringify(r.want)}`,
    r.got ? `      got  ${JSON.stringify(r.got)}` : '',
    r.problems.length ? `      problems: ${r.problems.join(' | ')}` : '',
    r.fixes.length ? `      fixes: ${r.fixes.join(' | ')}` : '',
    error ? `      error: ${error}` : '',
  ].filter(Boolean).join('\n');
  say(`${tag} ${c.id.padEnd(12)} ${seconds.toFixed(1).padStart(5)}s ${r.calls.length}× ${c.q.slice(0, 70)}${detail ? `\n${detail}` : ''}`);
}
await closeDb();

/** 95% Wilson interval of a rate, so a change smaller than the noise of a ~100-case set is not read as progress. */
function wilson(n: number, d: number): [number, number] {
  if (!d) return [0, 0];
  const z = 1.96; const p = n / d; const den = 1 + (z * z) / d;
  const mid = (p + (z * z) / (2 * d)) / den; const half = (z * Math.sqrt((p * (1 - p)) / d + (z * z) / (4 * d * d))) / den;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}
const pct = (n: number, d: number): string => {
  const [lo, hi] = wilson(n, d);
  return `${n}/${d} (${Math.round((n / Math.max(d, 1)) * 100)}%, 95% CI ${Math.round(lo * 100)}–${Math.round(hi * 100)}%)`;
};
const quantile = (xs: number[], q: number): number => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] as number : 0; };
const summary: Record<string, unknown> = {};
for (const split of SPLITS) {
  const rs = results.filter((r) => r.split === split);
  if (!rs.length) continue;
  const n = rs.length;
  const count = (p: (r: CaseOutcome) => boolean): number => rs.filter(p).length;
  const secs = rs.map((r) => r.seconds);
  const calls = rs.flatMap((r) => r.calls);
  const s = {
    cases: n,
    formExact: count((r) => r.exact),
    sameAnswer: count((r) => r.exact || r.sameAnswer === true),
    refused: count((r) => r.outcome === 'refused'),
    clarified: count((r) => r.outcome === 'clarify'),
    error: count((r) => r.outcome === 'error'),
    silentWrong: count((r) => r.silentWrong),
    secondsP50: quantile(secs, 0.5), secondsP90: quantile(secs, 0.9),
    callsPerQuestion: calls.length / n,
    promptTokensMean: calls.length ? Math.round(calls.reduce((a, c) => a + c.promptTokens, 0) / calls.length) : 0,
    promptMsP50: quantile(calls.map((c) => c.promptMs), 0.5), outMsP50: quantile(calls.map((c) => c.outMs), 0.5),
    fieldRight: Object.fromEntries(FIELDS.map(([k]) => [k, count((r) => r.outcome !== 'error' && !r.wrong.includes(k))])),
    stages: Object.fromEntries((['read', 'retrieval', 'pick', 'verify', 'error'] as const).map((st) => [st, count((r) => r.stage === st)])),
    metricCases: count((r) => r.metricOffered !== undefined),
    metricOffered: count((r) => r.metricOffered === true),
    metricPickedWhenOffered: count((r) => r.metricOffered === true && !r.wrong.includes('metric') && r.outcome !== 'error'),
    withExamples: count((r) => Boolean(r.examples?.length)),
  };
  summary[split] = s;
  say(`\n[${split}] ${n} cases`);
  say(`  form exact    ${pct(s.formExact, n)}`);
  say(`  same answer   ${pct(s.sameAnswer, n)}`);
  say(`  refused       ${pct(s.refused, n)}`);
  say(`  clarified     ${pct(s.clarified, n)}`);
  say(`  error         ${pct(s.error, n)}`);
  say(`  silent wrong  ${pct(s.silentWrong, n)}`);
  say(`  latency       p50 ${s.secondsP50.toFixed(1)}s  p90 ${s.secondsP90.toFixed(1)}s  ${s.callsPerQuestion.toFixed(2)} calls/question  ~${s.promptTokensMean} prompt tokens/call  prefill p50 ${s.promptMsP50}ms  decode p50 ${s.outMsP50}ms`);
  say(`  per field     ${FIELDS.map(([k]) => `${k} ${Math.round(((s.fieldRight[k] ?? 0) / n) * 100)}%`).join('  ')}`);
  say(`  misses by step ${Object.entries(s.stages).map(([k, v]) => `${k} ${v}`).join('  ')}`);
  say(`  metric offered ${pct(s.metricOffered, s.metricCases)}   picked when offered ${pct(s.metricPickedWhenOffered, s.metricOffered)}   with examples ${s.withExamples}/${n}`);
}
writeFileSync(out.replace(/\.txt$/, '.json'), JSON.stringify({ header, summary, results }, null, 2), 'utf8');
say(`\nreport: ${out} (+ .json)`);
