/**
 * Validator / executor safety checks (needs the DB for value lists, no chat model):
 *  - writes, server-side JavaScript, other collections and sensitive fields are rejected or unreachable
 *  - repair messages tell the model how to fix names on id fields, wrong values, unknown fields
 * Run: npx tsx tests/validate.ts
 */
import 'dotenv/config';
import { ClarifyError, QueryEngine, ToolInputError } from '../src/analytics/engine.js';
import { closeDb, connectDb } from '../src/db/client.js';
import { QueryExecutor } from '../src/query/execute.js';
import { validateQuery } from '../src/query/validate.js';
import { glossary } from '../src/semantic/glossary.js';

let failed = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${detail}`}`); };

const db = await connectDb();
const engine = new QueryEngine(db);
const exec = new QueryExecutor(engine, db);

async function rejects(name: string, collection: string, pipeline: Record<string, unknown>[], expect: RegExp): Promise<void> {
  try {
    await exec.prepare({ purpose: name, collection, pipeline });
    check(name, false, 'was accepted');
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    check(name, (e instanceof ToolInputError || e instanceof ClarifyError) && expect.test(m), m.slice(0, 160));
  }
}

await rejects('$out is rejected', 'domains', [{ $match: {} }, { $out: 'x' }], /not allowed/);
await rejects('$merge is rejected', 'domains', [{ $merge: { into: 'x' } }], /not allowed/);
await rejects('$where is rejected', 'domains', [{ $match: { $where: 'sleep(1000)' } }], /not allowed/);
await rejects('$function is rejected', 'domains', [{ $addFields: { x: { $function: { body: 'return 1', args: [], lang: 'js' } } } }], /not allowed/);
await rejects('$unionWith is rejected', 'domains', [{ $unionWith: 'users' }], /not allowed/);
await rejects('unknown collection', 'system.users', [{ $match: {} }], /Unknown collection/);
await rejects('$lookup into a non-allowed collection', 'domains', [{ $lookup: { from: 'secrets', localField: 'x', foreignField: '_id', as: 'y' } }], /not an available collection/);
await rejects('password field is unknown', 'users', [{ $match: { password: { $exists: true } } }], /Unknown field "password"/);
await rejects('credentials are unknown', 'domains', [{ $project: { c: '$submission.credentials' } }], /Unknown field/);
await rejects('$graphLookup outside users', 'domains', [{ $graphLookup: { from: 'tasks', startWith: '$taskId', connectFromField: '_id', connectToField: '_id', as: 't' } }], /only available on "users"/);
const uFix = await validateQuery({ purpose: 'user auto-fix', collection: 'domains', pipeline: [{ $match: { developers: 'Ajay' } }] }, engine);
check('name on a user-id field auto-fixed to $user', JSON.stringify(uFix.query.pipeline).includes('{"$user":"Ajay"}') && uFix.notes.length > 0);
const tFix = await validateQuery({ purpose: 'task auto-fix', collection: 'domains', pipeline: [{ $match: { taskId: 'RD-652' } }] }, engine);
check('project code on taskId auto-fixed to $task', JSON.stringify(tFix.query.pipeline).includes('{"$task":"RD-652"}'));
const dFix = await validateQuery({ purpose: 'date auto-fix', collection: 'domains', pipeline: [{ $match: { createdAt: 'last_month' } }] }, engine);
check('period string on date auto-fixed to $inPeriod', JSON.stringify(dFix.query.pipeline).includes('{"$inPeriod":"last_month"}'));
await rejects('invalid date string on date field', 'domains', [{ $match: { createdAt: 'banana' } }], /is a date/);
await rejects('not a stored value', 'domains', [{ $match: { status: 'Finished' } }], /not a stored value/);
await rejects('$segment is rejected', 'domains', [{ $match: { $segment: 'overdue' } }], /not supported/);
await rejects('domainName in $project on domains', 'domains', [{ $project: { _id: 0, domainName: 1 } }], /Unknown field "domainName"/);
await rejects('qaOutcome in $group on domains', 'domains', [{ $group: { _id: '$qaOutcome', n: { $sum: 1 } } }], /Unknown field "qaOutcome"/);
await rejects('unknown field in $sort after $group', 'domains', [{ $group: { _id: '$status', n: { $sum: 1 } } }, { $sort: { nope: -1 } }], /Unknown field "nope"/);
await rejects('made-up value on free-text field', 'domains', [{ $match: { terminatedReason: 'Client rejected solution' } }], /not a stored value/);
await rejects('too many stages', 'domains', Array.from({ length: 16 }, () => ({ $match: {} })), /maximum/);

// QA 2026-12-02: macros follow the field's type ($task / $user mean "this task / person", whatever field they sit on).
const codeFix = await validateQuery({ purpose: 'task by code', collection: 'tasks', pipeline: [{ $match: { projectCode: { $task: 'rd 655' } } }] }, engine);
check('$task on projectCode becomes the code text', JSON.stringify(codeFix.query.pipeline).includes('"projectCode":"RD-655"'), JSON.stringify(codeFix.query.pipeline));
const codeRun = await exec.run(await exec.prepare({ purpose: 'task by code', collection: 'tasks', pipeline: [{ $match: { projectCode: { $task: 'RD-655' } } }, { $project: { _id: 0, industryType: 1 } }] }));
check('task attribute by project code returns the task', codeRun.rows?.length === 1, JSON.stringify(codeRun.rows));
const idRun = await exec.run(await exec.prepare({ purpose: 'task by id', collection: 'tasks', pipeline: [{ $match: { _id: { $task: 'RD-655' } } }, { $count: 'n' }] }));
check('$task on tasks._id still matches by id', Number(idRun.rows?.[0]?.['n']) === 1, JSON.stringify(idRun.rows));
const manyRun = await exec.run(await exec.prepare({ purpose: 'several codes', collection: 'domains', pipeline: [{ $match: { taskId: { $task: { $in: ['RD-655', 'OPS-276'] } } } }, { $group: { _id: '$taskId' } }, { $count: 'n' }] }));
check('$task with {$in: [...]} matches each code', Number(manyRun.rows?.[0]?.['n']) === 2, JSON.stringify(manyRun.rows));
await rejects('$task on a field that is not a task', 'domains', [{ $match: { name: { $task: 'RD-655' } } }], /taskId/);
const fmt = await exec.run(await exec.prepare({ purpose: 'sample file format', collection: 'tasks', pipeline: [{ $match: { projectCode: 'RD-655' } }, { $project: { _id: 0, oputputFormat: 1 } }] }));
check('sample file format (tasks.oputputFormat) is readable', typeof fmt.rows?.[0]?.['oputputFormat'] === 'string', JSON.stringify(fmt.rows));
await rejects('unknown task field points at the domain field', 'tasks', [{ $match: { projectCode: 'RD-655' } }, { $project: { _id: 0, platform: 1 } }], /domains\.typeOfPlatform.*domains\.taskId = tasks\._id/);
await rejects('region on tasks points at domains.Region', 'tasks', [{ $project: { _id: 0, region: 1 } }], /domains\.Region/);
const idle = await exec.run(await exec.prepare({ purpose: 'known status, maybe no records', collection: 'domains', pipeline: [{ $match: { status: 'YetToAssign' } }, { $count: 'n' }] }));
check('a known status with no records today is accepted (answer 0 or more)', !idle.error);
// Regex checks: a valid regex that matches nothing is not "invalid"; free text is not checked against stored values.
await rejects('regex matching no enum value says so', 'domains', [{ $match: { status: { $regex: 'zzzz' } } }], /matched no stored values/);
await rejects('broken regex is reported as invalid', 'domains', [{ $match: { status: { $regex: '(' } } }], /Invalid regex/);
const freeText = await validateQuery({ purpose: 'free text', collection: 'tasks', pipeline: [{ $match: { description: { $regex: 'https://www.bershka.com/sa/en/', $options: 'i' } } }] }, engine);
check('regex on free text is accepted even without a match', freeText.query.pipeline.length === 1);

// Accepted and secured: projection first, sensitive data unreachable even through lookups.
const p = await exec.prepare({ purpose: 'users via lookup', collection: 'domains', pipeline: [{ $limit: 1 }, { $lookup: { from: 'users', localField: 'developers', foreignField: '_id', as: 'devs' } }] });
const first = p.pipeline.find((s) => '$project' in s) as Record<string, Record<string, unknown>> | undefined;
check('pipeline starts with the allow-list projection', !!first && !('submission' in (first['$project'] ?? {})) && 'submission.complexity' in (first['$project'] ?? {}));
const lookup = p.pipeline.find((s) => '$lookup' in s) as { $lookup: { pipeline: Record<string, Record<string, unknown>>[] } } | undefined;
check('lookup sub-pipeline is projected', !!lookup && JSON.stringify(lookup.$lookup.pipeline).includes('"$project"') && !JSON.stringify(lookup.$lookup.pipeline).includes('password'));
const run = await exec.run(p);
check('no password in lookup output', !JSON.stringify(run.rows).toLowerCase().includes('password'));

const g = await exec.run(await exec.prepare({ purpose: 'graph', collection: 'users', pipeline: [{ $limit: 1 }, { $graphLookup: { from: 'users', startWith: '$_id', connectFromField: '_id', connectToField: 'reportingTo', as: 'team' } }] }));
check('graphLookup output has no sensitive fields', !/password|email|phone/i.test(JSON.stringify(g.rows)));

const fixed = await exec.prepare({ purpose: 'case', collection: 'domains', pipeline: [{ $match: { status: 'terminated' } }, { $count: 'n' }] });
check('value casing is fixed with a note', fixed.notes.some((n) => n.includes('Terminated')));

const lim = await exec.prepare({ purpose: 'limit', collection: 'domains', pipeline: [{ $match: {} }] });
check('row output is capped', JSON.stringify(lim.pipeline[lim.pipeline.length - 1]) === '{"$limit":201}');

const rej = await exec.prepare({
  purpose: 'rejected this month',
  collection: 'domains',
  pipeline: [{ $unwind: '$rejectReasons' }, { $match: { 'rejectReasons.rejectedByRole': 'TL', 'rejectReasons.rejectedAt': { $inPeriod: 'this_month' } } }, { $count: 'n' }],
});
check('rejectReasons.rejectedAt & rejectedByRole accepted', rej.pipeline.length > 0);

// Glossary terms (config/glossary.json): every term with stages validates and runs on its collection.
for (const t of glossary.terms().filter((x) => x.stages)) {
  try {
    const r = await exec.run(await exec.prepare({ purpose: `term ${t.term}`, collection: t.collection, pipeline: [{ $term: t.term }, { $count: 'n' }] }));
    check(`term "${t.term}" validates and runs`, !r.error, r.error ?? '');
  } catch (e) { check(`term "${t.term}" validates and runs`, false, e instanceof Error ? e.message : String(e)); }
}
const viaMatch = await exec.prepare({ purpose: 'term in $match', collection: 'domains', pipeline: [{ $match: { $term: 'currently in delay', Region: 'India' } }, { $count: 'n' }] });
check('$term inside $match keeps the other conditions', JSON.stringify(viaMatch.query.pipeline).includes('"Region":"India"') && JSON.stringify(viaMatch.query.pipeline).includes('delayedCount'));
check('a term used is noted', viaMatch.notes.some((n) => n.includes('currently in delay')));
const byAlias = await exec.prepare({ purpose: 'alias', collection: 'domains', pipeline: [{ $term: 'overdue' }, { $count: 'n' }] });
check('a term can be named by its alias', JSON.stringify(byAlias.query.pipeline).includes('delayedCount'));
await rejects('unknown term suggests close ones', 'domains', [{ $term: 'QA delayed things' }], /not a defined term.*(QA|delay)/);
await rejects('term on the wrong collection says where it belongs', 'tasks', [{ $term: 'currently in delay' }], /defined on domains/);
await rejects('guidance-only term is not a stage', 'domains', [{ $term: 'assigned between dates' }], /guidance/);
await rejects('$term inside an expression is explained', 'domains', [{ $group: { _id: { $term: 'pending' } } }], /pipeline stage of its own/);
check('a question names its terms (longest first)', glossary.mentioned('how many task is currently in delay ?')[0]?.term === 'currently in delay');
check('"submitted delayed" is not read as two terms first', glossary.mentioned('how many task is in submitted delayed?')[0]?.term === 'submitted delayed');

await closeDb();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exitCode = failed ? 1 : 0;
