/**
 * Startup: check Ollama, connect to MongoDB (and say which database it is), sync the document-search index, then
 * start the web server, or the terminal chat with --cli. --reindex rebuilds the index from scratch.
 */
import 'dotenv/config';
import type { Context } from './ask.js';
import { loadConfig } from './config.js';
import { closeDb, connectDb, dbInfo } from './db.js';
import { checkOllama, warmUp } from './llm.js';
import { prepareSearch } from './rag/store.js';
import { syncIndex } from './rag/sync.js';
import { Refs } from './refs.js';
import { runRepl } from './repl.js';
import { lanAddresses, startServer } from './server/server.js';
import type { StoredDoc } from './types.js';

async function main(): Promise<void> {
  const cfg = loadConfig();
  console.log(`Models: chat=${cfg.chatModel}  embed=${cfg.embedModel}  (${cfg.baseUrl})`);
  const problems = await checkOllama(cfg);
  if (problems.length) {
    problems.forEach((p) => console.error(`✖ ${p}`));
    process.exitCode = 1;
    return;
  }

  const db = await connectDb();
  const info = await dbInfo(db);
  console.log(`Database: ${info.database} on ${info.host}  (${Object.entries(info.counts).map(([k, v]) => `${k} ${v}`).join(', ')})`);
  console.log('  These counts must match the dashboard\'s database, or the numbers will differ.');

  let docs: readonly StoredDoc[] = [];
  const t = Date.now();
  const sync = await syncIndex(db, cfg, { force: process.argv.includes('--reindex'), log: (m) => console.log(`  ${m}`) });
  docs = sync.index.docs;
  prepareSearch(docs);
  console.log(`Search index: ${sync.total} records (+${sync.added} new, ~${sync.updated} updated, -${sync.removed} removed) in ${((Date.now() - t) / 1000).toFixed(1)}s`);
  await warmUp(cfg);

  const ctx: Context = { db, refs: new Refs(db), docs: () => docs };
  if (process.argv.includes('--cli')) {
    await runRepl(ctx);
    await closeDb();
    return;
  }
  const port = Number(process.env['PORT'] ?? 47831);
  const server = await startServer(ctx, process.env['HOST'] ?? '0.0.0.0', port);
  console.log(`\nChatbot is running:\n  http://localhost:${port}`);
  for (const ip of lanAddresses()) console.log(`  http://${ip}:${port}`);
  const stop = (): void => { server.close(); void closeDb().then(() => process.exit(0)); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch(async (e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  await closeDb();
  process.exitCode = 1;
});
