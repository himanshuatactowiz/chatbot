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

await closeDb();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exitCode = failed ? 1 : 0;
