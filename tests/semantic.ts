import 'dotenv/config';
import { QueryEngine } from '../src/analytics/engine.js';
import { TOOL_BY_NAME } from '../src/analytics/tools.js';
import { closeDb, connectDb } from '../src/db/client.js';

const db = await connectDb();
const engine = new QueryEngine(db);
let failed = 0;
const run = (t: string, a: unknown) => TOOL_BY_NAME.get(t)!.execute(a, { engine, db });
const direct = (c: string, q: object) => db.collection(c).countDocuments(q);

const cases: [string, string, string, object, string][] = [
  // [label, entity, field, value, expected mongo filter]
  ['"Team Lead" -> TL', 'users', 'role', { role: 'TL' }, 'Team Lead'],
  ['"team leaders" -> TL', 'users', 'role', { role: 'TL' }, 'team leaders'],
  ['"Assistant Team Lead" -> ATL', 'users', 'role', { role: 'ATL' }, 'Assistant Team Lead'],
  ['"QA team lead" -> QATL', 'users', 'role', { role: 'QATL' }, 'QA team lead'],
  ['"tester" -> QA', 'users', 'role', { role: 'QA' }, 'tester'],
  ['"engineer" -> Developer', 'users', 'role', { role: 'Developer' }, 'engineer'],
  ['"completed" -> submitted', 'domains', 'status', { status: 'submitted' }, 'completed'],
  ['"cancelled" -> Terminated', 'domains', 'status', { status: 'Terminated' }, 'cancelled'],
  ['"paused" -> On-Hold', 'domains', 'status', { status: 'On-Hold' }, 'paused'],
  ['"in development" -> Under-Development', 'domains', 'status', { status: 'Under-Development' }, 'in development'],
  ['"ecommerce" -> E-Commerce', 'tasks', 'industryType', { industryType: 'E-Commerce' }, 'ecommerce'],
  ['"operations team" dept -> Operations', 'tasks', 'department', { department: 'Operations' }, 'ops'],
];
for (const [label, entity, field, mongo, value] of cases) {
  try {
    const r = await run('count', { entity, filters: [{ field, op: 'eq', value }] });
    const want = await direct(entity === 'qa' ? 'qadatas' : entity, mongo);
    const ok = r['count'] === want;
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: ${String(r['count'])} (expected ${want})  ${JSON.stringify(r['filtersApplied'])}`);
  } catch (e) { failed++; console.log(`FAIL  ${label}: ${e instanceof Error ? e.message : e}`); }
}

// embedding-only paths (no glossary entry): informational, shows what the model similarity picks
for (const [entity, field, value] of [['users', 'role', 'quality assurance engineer'], ['users', 'role', 'senior leadership'], ['domains', 'status', 'being worked on right now'], ['domains', 'status', 'banana']] as const) {
  try { const r = await run('count', { entity, filters: [{ field, value }] }); console.log(`INFO  "${value}" -> ${JSON.stringify(r['filtersApplied'])} = ${String(r['count'])}`); }
  catch (e) { console.log(`INFO  "${value}" -> rejected: ${(e instanceof Error ? e.message : '').slice(0, 140)}`); }
}

// field-name resolution
for (const [name, field] of [['"website address" field', 'website address'], ['"country" field', 'country'], ['"deadline" field', 'deadline'], ['"person in charge" field', 'person in charge']]) {
  try { const r = await run('list_records', { entity: 'domains', fields: [field], limit: 1 }); console.log(`INFO  ${name} -> ${JSON.stringify(Object.keys((r['rows'] as object[])[0] ?? {}))}`); }
  catch (e) { console.log(`INFO  ${name} -> rejected: ${(e instanceof Error ? e.message : '').slice(0, 140)}`); }
}
// entity alias
const e1 = await run('count', { entity: 'employees', filters: [{ field: 'role', value: 'Team Lead' }] });
const ok = e1['count'] === (await direct('users', { role: 'TL' }));
if (!ok) failed++;
console.log(`${ok ? 'PASS' : 'FAIL'}  entity "employees" + "Team Lead" -> ${String(e1['count'])}`);

await closeDb();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exitCode = failed ? 1 : 0;
