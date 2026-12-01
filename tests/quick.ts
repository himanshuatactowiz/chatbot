/**
 * Malformed filters a small model sends (null values, "null" strings, Mongo-style objects, synonyms) must still
 * give the exact count. Run: npx tsx tests/quick.ts
 * (Keyword routing tests were removed with the routing itself; question understanding is tested end to end in
 *  tests/golden.ts and the question bank.)
 */
import 'dotenv/config';
import { QueryEngine } from '../src/analytics/engine.js';
import { TOOL_BY_NAME } from '../src/analytics/tools.js';
import { closeDb, connectDb } from '../src/db/client.js';

let failed = 0;
const check = (name: string, ok: boolean): void => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); };

const db = await connectDb();
const engine = new QueryEngine(db);
const run = (t: string, a: unknown) => TOOL_BY_NAME.get(t)!.execute(a, { engine, db });

const direct = await db.collection('tasks').countDocuments({ completeDate: null });
for (const [name, filters] of [
  ['value null', [{ field: 'completeDate', op: 'eq', value: null }]],
  ['value "null"', [{ field: 'completeDate', value: 'null' }]],
  ['exists false', [{ field: 'completeDate', op: 'exists', value: false }]],
  ['synonym field "completed"', [{ field: 'completed', value: null }]],
  ['mongo style {$eq:null}', [{ field: 'completeDate', value: { $eq: null } }]],
] as const) {
  try { const r = await run('count', { entity: 'tasks', filters }); check(`count tasks ${name} = ${String(r['count'])} (expected ${direct})`, r['count'] === direct); }
  catch (e) { check(`count tasks ${name}: ${e instanceof Error ? e.message : e}`, false); }
}
await closeDb();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exitCode = failed ? 1 : 0;
