import 'dotenv/config';
import { QueryEngine } from '../src/analytics/engine.js';
import { TOOL_BY_NAME } from '../src/analytics/tools.js';
import { closeDb, connectDb } from '../src/db/client.js';
import { live } from './live.js';

const db = await connectDb();
const engine = new QueryEngine(db);
const expected = await db.collection('domains').countDocuments(await live(engine, 'domains', { status: 'Terminated' }));
let failed = 0;
const variants: [string, unknown][] = [
  ['canonical', { entity: 'domains', filters: [{ field: 'status', op: 'eq', value: 'Terminated' }] }],
  ['mongo-style value', { entity: 'domains', filters: [{ field: 'status', value: { $eq: 'Terminated' } }] }],
  ['operator alias =', { entity: 'domains', filters: [{ field: 'status', operator: '=', value: 'Terminated' }] }],
  ['single object, not array', { entity: 'domains', filters: { field: 'status', op: 'eq', value: 'terminated' } }],
  ['filters as JSON string', { entity: 'domains', filters: '[{"field":"status","value":"Terminated"}]' }],
  ['value in array', { entity: 'domains', filters: [{ field: 'status', op: 'in', value: ['Terminated'] }] }],
];
for (const [name, args] of variants) {
  try {
    const r = await TOOL_BY_NAME.get('count')!.execute(args, { engine, db });
    const ok = r['count'] === expected;
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} -> ${String(r['count'])}`);
  } catch (e) { failed++; console.log(`FAIL  ${name}: ${e instanceof Error ? e.message : e}`); }
}
try { await TOOL_BY_NAME.get('count')!.execute({ entity: 'domains', filters: [{ field: 'status', value: { a: 1, b: 2 } }] }, { engine, db }); console.log('FAIL  garbage value accepted'); failed++; }
catch (e) { const m = e instanceof Error ? e.message : ''; const ok = m.includes('must look like'); if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  garbage value gives a repair hint`); }
await closeDb();
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exitCode = failed ? 1 : 0;
