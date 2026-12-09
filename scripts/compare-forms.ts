/**
 * Two test:forms reports side by side: which cases a change fixed, which it broke, and the silent-wrong cases that
 * came or went. Totals hide trades (5 fixed and 5 broken read as "no change"); this shows them.
 *
 *   npx tsx scripts/compare-forms.ts logs/forms/<before>.json logs/forms/<after>.json
 */
import { readFileSync } from 'node:fs';

interface R { id: string; split: string; q: string; outcome: string; exact: boolean; silentWrong: boolean; sameAnswer: boolean | 'n/a'; stage?: string; want?: unknown; got?: unknown }
interface Report { header: { chatModel: string; git?: { sha: string } }; results: R[] }

const [a, b] = process.argv.slice(2);
if (!a || !b) { console.error('usage: npx tsx scripts/compare-forms.ts <before.json> <after.json>'); process.exit(1); }
const load = (p: string): Report => JSON.parse(readFileSync(p, 'utf8')) as Report;
const before = load(a); const after = load(b);
const byId = new Map(before.results.map((r) => [r.id, r]));

const state = (r: R): string => (r.exact ? 'exact' : r.silentWrong ? 'WRONG' : r.outcome === 'ok' ? (r.sameAnswer === true ? 'same' : 'miss') : r.outcome);
const good = (r: R): boolean => r.exact || r.sameAnswer === true;

const fixed: string[] = []; const broke: string[] = []; const moved: string[] = [];
for (const r of after.results) {
  const o = byId.get(r.id);
  if (!o) continue;
  const line = `${r.id.padEnd(12)} ${state(o).padEnd(7)} -> ${state(r).padEnd(7)} ${r.stage ? `[${r.stage}] ` : ''}${r.q.slice(0, 70)}`;
  if (!good(o) && good(r)) fixed.push(line);
  else if (good(o) && !good(r)) broke.push(line);
  else if (state(o) !== state(r)) moved.push(line);
}

const totals = (rep: Report, split?: string): string => {
  const rs = rep.results.filter((r) => !split || r.split === split);
  const n = rs.length;
  const c = (p: (r: R) => boolean): string => `${rs.filter(p).length}`;
  return `${n} cases  exact ${c((r) => r.exact)}  same ${c(good)}  clarify ${c((r) => r.outcome === 'clarify')}  silent wrong ${c((r) => r.silentWrong)}`;
};

console.log(`before ${a}  (${before.header.chatModel} @ ${before.header.git?.sha.slice(0, 8) ?? '?'})`);
console.log(`after  ${b}  (${after.header.chatModel} @ ${after.header.git?.sha.slice(0, 8) ?? '?'})\n`);
for (const split of [...new Set(after.results.map((r) => r.split))]) {
  console.log(`[${split}]`);
  console.log(`  before ${totals(before, split)}`);
  console.log(`  after  ${totals(after, split)}`);
}
console.log(`\nfixed (${fixed.length})\n${fixed.join('\n')}`);
console.log(`\nbroke (${broke.length})\n${broke.join('\n')}`);
console.log(`\nother changes (${moved.length})\n${moved.join('\n')}`);
