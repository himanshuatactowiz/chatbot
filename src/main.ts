import 'dotenv/config';
import { QueryEngine } from './analytics/engine.js';
import { runRepl } from './chat/repl.js';
import { loadConfig } from './config/loader.js';
import { closeDb, connectDb } from './db/client.js';
import { syncIndex, type SyncResult } from './index/sync.js';
import { buildGraph } from './graph/graph.js';
import { checkOllama, warmUp } from './llm/ollama.js';
import { prepareSearch } from './index/store.js';
import { ExampleStore } from './semantic/examples.js';
import { lanAddresses, startServer } from './server/server.js';
import type { StoredDoc } from './types.js';

const DEFAULT_PORT = 47831; // deliberately uncommon

async function main(): Promise<void> {
  const force = process.argv.includes('--reindex');
  const cli = process.argv.includes('--cli');
  const cfg = loadConfig();
  console.log(`Models: chat=${cfg.chatModel}  embed=${cfg.embedModel}  (${cfg.baseUrl})`);

  const problems = await checkOllama(cfg);
  if (problems.length) {
    problems.forEach((p) => console.error('✖ ' + p));
    process.exitCode = 1;
    return;
  }

  console.log('Connecting to MongoDB (read-only)…');
  const db = await connectDb();
  const engine = new QueryEngine(db);

  let docs: readonly StoredDoc[] = [];
  let builtAt = '';
  const sync = async (forceRebuild: boolean): Promise<void> => {
    const t = Date.now();
    console.log(forceRebuild ? 'Rebuilding index…' : 'Syncing index with database…');
    const r: SyncResult = await syncIndex(db, loadConfig(), { force: forceRebuild, log: (m) => console.log('  ' + m) });
    docs = r.index.docs;
    builtAt = r.index.builtAt;
    prepareSearch(docs); // pack vectors once, not on the first question
    engine.clearCaches();
    console.log('Scanning database schema…');
    await engine.refreshSchema((m) => console.log(m));
    console.log(`Index ready: ${r.total} docs (+${r.added} new, ~${r.updated} updated, -${r.removed} removed, ${r.reused} unchanged) in ${((Date.now() - t) / 1000).toFixed(1)}s`);
  };
  await sync(force);
  console.log('Loading the models into memory…');
  const warm = Date.now();
  // Chat + embedding model load and example vectors (cached on disk) in parallel.
  await Promise.all([warmUp(loadConfig()), new ExampleStore().warm(loadConfig())]);
  console.log(`  model ready in ${((Date.now() - warm) / 1000).toFixed(1)}s`);

  const graph = buildGraph({ db, engine, getDocs: () => docs });

  if (cli) {
    await runRepl(graph, { reindex: () => sync(false) });
    await closeDb();
    return;
  }

  const port = Number(process.env['PORT'] ?? DEFAULT_PORT);
  const host = process.env['HOST'] ?? '0.0.0.0';
  const server = await startServer({ graph, indexInfo: () => ({ docs: docs.length, builtAt }), reindex: () => sync(false) }, host, port);
  console.log('\nChatbot is running. Open it at:');
  console.log(`  http://localhost:${port}`);
  for (const ip of lanAddresses()) console.log(`  http://${ip}:${port}`);
  console.log('Press Ctrl+C to stop.');

  const stop = (): void => { server.close(); void closeDb().then(() => process.exit(0)); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch(async (e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  await closeDb();
  process.exitCode = 1;
});
