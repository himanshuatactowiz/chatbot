/**
 * Plan checks (no model, no database): the mistakes from the 3 Dec chat logs are caught, and no verified example in
 * config/examples.json is flagged (a false alarm would cost a model call on a correct plan).
 * Run: npx tsx tests/plan-checks.ts
 */
import { readFileSync } from 'node:fs';
import { glossary } from '../src/semantic/glossary.js';
import { groundingProblem, missedTermProblem, namedTerms, showBothCounts } from '../src/semantic/plan-checks.js';
import { PlanSchema, type Plan } from '../src/semantic/spec.js';

let failed = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${detail}`}`); };
const plan = (collection: string, pipeline: object[]): Plan => PlanSchema.parse({ route: 'data', queries: [{ purpose: 'x', collection, pipeline }], present: { kind: 'number' }, termsNotUsed: [] });

// ---------------------------------------------------------------- the 3 Dec mistakes
check('own filter instead of the term "open" is sent back',
  !!missedTermProblem(glossary, plan('domains', [{ $match: { status: { $ne: 'Terminated' } } }, { $count: 'n' }]), 'how many domains are open'));
check('the term itself is accepted',
  !missedTermProblem(glossary, plan('domains', [{ $term: 'open' }, { $count: 'n' }]), 'how many domains are open'));
check('the term by alias inside $match is accepted',
  !missedTermProblem(glossary, plan('domains', [{ $match: { $term: 'open domains', Region: 'India' } }, { $count: 'n' }]), 'how many domains are open in India'));
check('a status the user named is not a rewrite ("QA pending" is not the term "pending")',
  !missedTermProblem(glossary, plan('domains', [{ $match: { status: 'QA Pending' } }, { $count: 'n' }]), 'how many tasks are in QA pending'));
check('a term the plan declined (termsNotUsed) is not forced',
  !missedTermProblem(glossary, { ...plan('domains', [{ $match: { status: { $ne: 'Terminated' } } }]), termsNotUsed: [{ term: 'open', reason: 'user means not terminated' }] }, 'how many domains are open'));

const codes = plan('tasks', [{ $match: { _id: { $in: [{ $task: 'RD-655' }, { $task: 'OPS-276' }] } } }, { $count: 'n' }]);
check('project codes the user did not name are rejected', !!groundingProblem(codes, 'how many open tasksa re there'));
check('project codes the user wrote (any spelling) are fine', !groundingProblem(codes, 'compare rd 655 and OPS276'));
check('codes from the previous answer are fine (follow-ups)', !groundingProblem(codes, 'and how many domains do they have', 'Queries: [{"$task":"RD-655"},{"$task":"OPS-276"}]'));
const person = plan('domains', [{ $match: { developers: { $user: 'Ajay Chauhan' } } }, { $count: 'n' }]);
check('a person named by first name is fine', !groundingProblem(person, 'how many domains is ajay working on'));
check('a person the user did not name is rejected', !!groundingProblem(person, 'how many domains are under development'));

const both = showBothCounts(plan('domains', [{ $term: 'not feasible' }, { $count: 'domains' }]), 'give count of total not feasible task?');
check('a task question counted on domains gets domains and tasks', JSON.stringify(both.queries[0]?.pipeline).includes('"$addToSet":"$taskId"'));
const dom = plan('domains', [{ $term: 'not feasible' }, { $count: 'domains' }]);
check('a domain question keeps its single count', showBothCounts(dom, 'give count of total not feasible domain ?') === dom);
const grouped = plan('domains', [{ $group: { _id: '$taskId' } }, { $count: 'tasks' }]);
check('an already grouped count is left alone', showBothCounts(grouped, 'how many R&D tasks are there') === grouped);

check('"not feasible" is one term, not also "feasible"', namedTerms(glossary, 'give count of total not feasible domain ?').map((t) => t.term).join() === 'not feasible');
check('"total" (no filter) is never forced', !namedTerms(glossary, 'total feasible domains').some((t) => t.term === 'total'));

// ---------------------------------------------------------------- no false alarms on verified examples
const examples = JSON.parse(readFileSync('config/examples.json', 'utf8')) as { q: string; plan: unknown }[];
let scanned = 0;
for (const ex of examples) {
  const r = PlanSchema.safeParse(ex.plan);
  if (!r.success) continue;
  scanned++;
  const problem = groundingProblem(r.data, ex.q) ?? missedTermProblem(glossary, r.data, ex.q);
  if (problem) check(`example not flagged: ${ex.q}`, false, problem.slice(0, 200));
  if (showBothCounts(r.data, ex.q) !== r.data) check(`example not rewritten: ${ex.q}`, false, 'its domain count would gain a task count');
}
check(`${scanned} verified examples pass the checks unchanged`, scanned > 50);

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exitCode = failed ? 1 : 0;
