/**
 * Ask a few questions through the full chain and print the plan, result and timing.
 *   npx tsx tests/try.ts "how many domains were submitted after a delay" "average delays per region"
 */
import 'dotenv/config';
import { QueryEngine } from '../src/analytics/engine.js';
import { closeDb, connectDb } from '../src/db/client.js';
import { ask, buildGraph } from '../src/graph/graph.js';
import { loadIndex } from '../src/index/store.js';
import { perfSummary } from '../src/perf/metrics.js';

process.env['NO_QUERY_LOG'] = '1';
const db = await connectDb();
const docs = loadIndex()?.docs ?? [];
const graph = buildGraph({ db, engine: new QueryEngine(db), getDocs: () => docs });
for (const q of process.argv.slice(2)) {
  const t = Date.now();
  const r = await ask(graph, q);
  console.log(`\n=== ${q}  (${((Date.now() - t) / 1000).toFixed(1)}s)\nperf: ${r.perf ? perfSummary(r.perf) : 'n/a'}\nplan: ${JSON.stringify(r.plan)}\ncalls: ${r.toolRuns.map((x) => `${x.tool}${x.error ? ` ERROR ${x.error.slice(0, 160)}` : ''}`).join(' > ')}\n${r.answer.slice(0, 700)}`);
}
await closeDb();
