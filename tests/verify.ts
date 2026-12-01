import 'dotenv/config';
import { QueryEngine } from '../src/analytics/engine.js';
import { TOOL_BY_NAME } from '../src/analytics/tools.js';
import { closeDb, connectDb } from '../src/db/client.js';
import { buildDocuments } from '../src/index/builders.js';
import { live } from './live.js';

const db = await connectDb();
const engine = new QueryEngine(db);
let failed = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${detail}`); };
const run = async (tool: string, args: unknown): Promise<Record<string, unknown>> => TOOL_BY_NAME.get(tool)!.execute(args, { engine, db });

const docs = await buildDocuments(db);
const byType = new Map<string, number>();
docs.forEach((d) => byType.set(d.type, (byType.get(d.type) ?? 0) + 1));
console.log('docs:', docs.length, Object.fromEntries(byType));
const all = docs.map((d) => d.text).join('\n').toLowerCase();
for (const bad of ['originalpassword', 'password', '\\\\172.', 'resetpassword', '@actowiz']) check(`no "${bad}" in index text`, !all.includes(bad));
const taskDoc = docs.find((d) => d.type === 'task');
console.log('\n--- sample task doc ---\n' + taskDoc?.text.slice(0, 900));
console.log('\n--- sample domain doc ---\n' + docs.find((d) => d.type === 'domain' && d.text.includes('QA outcome'))?.text.slice(0, 900));

const direct = async (c: string, q: object): Promise<number> => db.collection(c).countDocuments(await live(engine, c, q));
const r1 = await run('count', { entity: 'domains', filters: [{ field: 'status', op: 'eq', value: 'terminated' }] });
check('domains Terminated', r1['count'] === (await direct('domains', { status: 'Terminated' })), `= ${String(r1['count'])}`);
const r2 = await run('count', { entity: 'tasks', filters: [{ field: 'department', value: 'R&D' }] });
check('tasks R&D', r2['count'] === (await direct('tasks', { department: 'R&D' })), `= ${String(r2['count'])}`);
const r3 = await run('count', { entity: 'users', filters: [{ field: 'role', value: 'Developer' }, { field: 'isActive', value: true }] });
check('active developers', r3['count'] === (await direct('users', { role: 'Developer', isActive: true })), `= ${String(r3['count'])}`);
const r4 = await run('group_count', { entity: 'domains', groupBy: 'status' });
check('group sums to 2547', (r4['groups'] as { count: number }[]).reduce((a, g) => a + g.count, 0) === (await direct('domains', {})), JSON.stringify(r4['groups']).slice(0, 160));
const r5 = await run('count', { entity: 'domains', filters: [{ field: 'developers', value: 'Ajay Chauhan' }] });
console.log('domains with developer Ajay Chauhan =', r5['count'], r5['filtersApplied']);
try { await run('count', { entity: 'domains', filters: [{ field: 'status', value: 'nonsense' }] }); check('bad enum rejected', false); }
catch (e) { check('bad enum rejected with hint', e instanceof Error && e.message.includes('Valid values')); }
try { await run('count', { entity: 'users', filters: [{ field: 'password', value: 'x' }] }); check('password field blocked', false); }
catch (e) { check('password field blocked', e instanceof Error && e.message.includes('Unknown field')); }

// ---- cross-entity: "tasks" questions about per-domain fields (status lives on domains) ----
const udTasks = (await db.collection('domains').distinct('taskId', await live(engine, 'domains', { status: 'Under-Development' }))).length;
const udDomains = await direct('domains', { status: 'Under-Development' });
const c1 = await run('count', { entity: 'tasks', filters: [{ field: 'status', op: 'eq', value: 'Under-Development' }] });
check('tasks by domain status (count)', c1['count'] === udTasks && c1['matchingDomains'] === udDomains, `= ${String(c1['count'])} tasks / ${String(c1['matchingDomains'])} domains`);
const c2 = await run('list_records', { entity: 'tasks', fields: ['taskCode', 'title', 'status'], filters: [{ field: 'status', op: 'eq', value: 'Under-Development' }], limit: 100 });
check('list tasks by status: limit clamped, one row per domain', c2['totalMatching'] === udDomains && (c2['rows'] as unknown[]).length === Math.min(udDomains, 50) && c2['entity'] === 'domains', JSON.stringify((c2['rows'] as unknown[])[0]));
const c3 = await run('group_count', { entity: 'tasks', groupBy: 'status', filters: [{ field: 'status', op: 'eq', value: 'Under-Development' }], limit: 1 });
check('group tasks by status', JSON.stringify(c3['groups']) === JSON.stringify([{ key: 'Under-Development', count: udTasks, domains: udDomains }]), JSON.stringify(c3['groups']));
const rdIds = (await db.collection('tasks').find({ department: 'R&D' }, { projection: { _id: 1 } }).toArray()).map((t) => t['_id']);
const c4 = await run('count', { entity: 'domains', filters: [{ field: 'department', value: 'R&D' }] });
check('domains by task department', c4['count'] === (await direct('domains', { taskId: { $in: rdIds } })), `= ${String(c4['count'])}`);
const c5 = await run('group_count', { entity: 'domains', groupBy: 'department' });
check('domains grouped by task department sums to all domains', (c5['groups'] as { count: number }[]).reduce((a, g) => a + g.count, 0) === (await direct('domains', {})), JSON.stringify(c5['groups']));
// "under development" is recorded as either Under-Development or in-progress; exact stored names select one.
const devBoth = await direct('domains', { status: { $in: ['Under-Development', 'in-progress'] } });
for (const phrase of ['under development', 'in progress', 'Under Development', 'ongoing']) {
  const r = await run('count', { entity: 'domains', filters: [{ field: 'status', value: phrase }] });
  check(`"${phrase}" covers both dev statuses`, r['count'] === devBoth, `= ${String(r['count'])} ${JSON.stringify(r['filtersApplied'])}`);
}
for (const literal of ['Under-Development', 'in-progress']) {
  const r = await run('count', { entity: 'domains', filters: [{ field: 'status', value: literal }] });
  check(`literal "${literal}" selects one status`, r['count'] === (await direct('domains', { status: literal })), `= ${String(r['count'])}`);
}
const c6 = await run('list_records', { entity: 'tasks', fields: ['projectCode', 'title', 'status'], filters: [{ field: 'status', value: 'under development' }], limit: 50 });
const devTasks = (await db.collection('domains').distinct('taskId', await live(engine, 'domains', { status: { $in: ['Under-Development', 'in-progress'] } }))).length;
check('list "under development" tasks: all domains + distinct tasks', c6['totalMatching'] === devBoth && c6['distinctTasks'] === devTasks, `= ${String(c6['totalMatching'])} domains / ${String(c6['distinctTasks'])} tasks`);
const c7 = await run('stat', { entity: 'tasks', field: 'delayedCount', op: 'sum', filters: [] });
check('stat on a domain field for tasks', c7['entity'] === 'domains' && typeof c7['value'] === 'number', JSON.stringify(c7));

// small models fill optional arguments with "" / "all": treated as not given, not as invalid input
const kp = await run('kpi_target_progress', { month: '' });
check('kpi_target_progress with empty optional month', Array.isArray(kp['rows']) && (kp['rows'] as unknown[]).length > 0, JSON.stringify(kp).slice(0, 150));
const gc = await run('group_count', { entity: 'domains', groupBy: 'status', bucket: 'none', order: '', limit: 3 });
check('group_count with placeholder optionals', Array.isArray(gc['groups']) && (gc['groups'] as unknown[]).length === 3, JSON.stringify(gc).slice(0, 150));

for (const [t, a] of [['team_hierarchy', { person: 'Krushil' }], ['kpi_target_progress', {}], ['person_overview', { person: 'Krushil Gajjar' }]] as const) {
  try { const o = await run(t, a); check(`tool ${t}`, true, JSON.stringify(o).slice(0, 150)); } catch (e) { check(`tool ${t}`, false, String(e)); }
}
await closeDb();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exitCode = failed ? 1 : 0;
