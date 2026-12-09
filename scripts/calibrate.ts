/**
 * Fits the understanding thresholds to a test:forms report instead of choosing them by hand, so no threshold is set to
 * flip a particular case. Prints the values and their trade-offs; it changes nothing (copy them into
 * config/model.json yourself).
 *
 *   npx tsx scripts/calibrate.ts logs/forms/<report>.json [--ask-weight 2]
 *
 * Each item of each case (a condition or a name, with its top candidates and scores) is labelled from the expected
 * form:
 *   answerable    one of its candidates is in the expected form (the metric, a filter's field=value, or the field);
 *   should ask    the case expects a clarification, or the expected form uses none of its candidates (whatever is
 *                 picked will be wrong);
 *   (skipped)     cases without an expected metric form.
 *
 * conditionMinScore: an item whose best score is below it is asked about. Chosen to minimise
 *   askWeight * (should-ask items answered) + (answerable items asked about)
 * askWeight > 1 prefers asking over a wrong number (the 2026-12-09 decision: fewer wrong numbers).
 *
 * divergenceMargin: when the right candidate is not the top one, how far below the top it sits. Items whose top two
 * candidates are closer than this are checked by running both readings (answers that differ are asked about).
 * Chosen to cover 90% of the cases where the top candidate was wrong.
 */
import { readFileSync } from 'node:fs';

interface Item { n: number; text: string; candidates: string[] }
interface Want { intent?: string; metric?: string; filters?: { field: string; value: string }[] }
interface Result { id: string; split: string; want?: Want; items?: Item[] }

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
if (!file) { console.error('usage: npx tsx scripts/calibrate.ts <report.json> [--ask-weight 2]'); process.exit(1); }
const wIdx = args.indexOf('--ask-weight');
const askWeight = wIdx >= 0 ? Number(args[wIdx + 1]) : 2;
const report = JSON.parse(readFileSync(file, 'utf8')) as { header: { chatModel: string }; results: Result[] };

/** "metric:x 0.912" -> { key: "metric:x", score: 0.912 } */
const parse = (c: string): { key: string; score: number } => {
  const at = c.lastIndexOf(' ');
  return { key: c.slice(0, at).toLowerCase(), score: Number(c.slice(at + 1)) };
};

function rightKeys(w: Want): Set<string> {
  const out = new Set<string>();
  if (w.metric) out.add(`metric:${w.metric}`.toLowerCase());
  for (const f of w.filters ?? []) { out.add(`${f.field}=${f.value}`.toLowerCase()); out.add(`field:${f.field}`.toLowerCase()); }
  return out;
}

interface Labelled { id: string; best: number; answerable: boolean; topRight: boolean; gap: number }
const items: Labelled[] = [];
for (const r of report.results) {
  if (!r.want || !r.items?.length) continue;
  const clarify = r.want.intent === 'clarify';
  if (!clarify && r.want.intent !== 'metric') continue;
  const right = rightKeys(r.want);
  for (const it of r.items) {
    const cands = it.candidates.map(parse).filter((c) => Number.isFinite(c.score));
    const top = cands[0];
    if (!top) continue;
    const hit = cands.find((c) => right.has(c.key));
    const answerable = !clarify && Boolean(hit);
    const topRight = Boolean(hit && hit.key === top.key);
    // Right but not top: how far below the top. Right and top: how far above the next one.
    const gap = !hit ? NaN : topRight ? top.score - (cands[1]?.score ?? 0) : top.score - hit.score;
    items.push({ id: `${r.id}#${it.n}`, best: top.score, answerable, topRight, gap });
  }
}

const pos = items.filter((i) => i.answerable);
const neg = items.filter((i) => !i.answerable);
console.log(`report ${file} (${report.header.chatModel}): ${items.length} items, ${pos.length} answerable, ${neg.length} should ask`);

// conditionMinScore
const grid = Array.from({ length: 41 }, (_, i) => 0.3 + i * 0.01);
const rows = grid.map((t) => {
  const asked = pos.filter((i) => i.best < t).length;
  const passed = neg.filter((i) => i.best >= t).length;
  return { t, asked, passed, cost: askWeight * passed + asked };
});
const bestRow = rows.reduce((a, b) => (b.cost < a.cost ? b : a));
console.log(`\nconditionMinScore (askWeight ${askWeight}): threshold  answerable-asked  should-ask-answered  cost`);
for (const r of rows.filter((_, i) => i % 5 === 0 || _ === bestRow)) {
  console.log(`  ${r.t.toFixed(2)}${r === bestRow ? ' *' : '  '}   ${String(r.asked).padStart(5)}             ${String(r.passed).padStart(5)}            ${r.cost}`);
}
console.log(`  -> conditionMinScore ${bestRow.t.toFixed(2)}`);

// divergenceMargin
const wrongTop = pos.filter((i) => !i.topRight).map((i) => i.gap).sort((a, b) => a - b);
const rightTop = pos.filter((i) => i.topRight).map((i) => i.gap);
const q = (xs: number[], p: number): number => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))] ?? 0;
const margin = q(wrongTop, 0.9);
const checked = rightTop.filter((g) => g < margin).length;
console.log(`\ndivergenceMargin: the right candidate was not on top for ${wrongTop.length} items; 90% of them within ${margin.toFixed(3)}`);
console.log(`  -> divergenceMargin ${margin.toFixed(3)} (also runs the second reading for ${checked} of ${rightTop.length} items picked right; those are asked about only when the two numbers differ)`);
console.log('\nFitted on the cases in this report: judge them on held-out cases before trusting them.');
