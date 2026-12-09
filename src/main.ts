/**
 * Startup: check Ollama, connect to MongoDB (and say which database it is), sync the document-search index, then
 * start the web server, or the terminal chat with --cli. --reindex rebuilds the index from scratch.
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { ask, type AskResult, type Context, type Previous } from './ask.js';
import { loadConfig } from './config.js';
import { closeDb, connectDb, dbInfo } from './db.js';
import { checkOllama, warmUp } from './llm.js';
import { prepareSearch, type StoredDoc, syncIndex } from './rag/index.js';
import { Refs } from './refs.js';
import { ChatLog, lanAddresses, startServer } from './server/server.js';
import { compactForm } from './understand/form.js';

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

// ============ Terminal chat (npm run cli) ========================================================
/** Terminal chat (npm run cli). Same flow as the web page; /form shows the form the model filled. */
async function runRepl(ctx: Context): Promise<void> {
  const rl = createInterface({ input: stdin, output: stdout });
  const log = new ChatLog();
  const chatId = randomUUID();
  let previous: Previous | undefined;
  let showForm = false;
  console.log('\nAsk about tasks, domains, people, QA… Commands: /form on|off, /new, /exit\n');
  try {
    for (;;) {
      let line: string;
      try { line = (await rl.question('you> ')).trim(); } catch { break; }
      if (!line) continue;
      if (line === '/exit' || line === '/quit') break;
      if (line === '/new') { previous = undefined; console.log('(new conversation)'); continue; }
      if (line.startsWith('/form')) { showForm = line.endsWith('on'); continue; }
      let result: AskResult | undefined;
      let failure: unknown;
      try {
        process.stdout.write('bot> ');
        result = await ask(ctx, line, { previous, onToken: (t) => process.stdout.write(t) });
        if (result.answer.kind !== 'search') process.stdout.write(result.answer.text);
        process.stdout.write('\n');
        if (showForm && result.form) console.log(`\x1b[90mform: ${JSON.stringify(compactForm(result.form))}${result.problems.length ? `\nproblems: ${result.problems.join(' | ')}` : ''}\x1b[0m`);
        console.log(`\x1b[90m[${result.answer.kind}, ${result.seconds.toFixed(1)}s, ${result.attempts} model call${result.attempts > 1 ? 's' : ''}]\x1b[0m\n`);
        if (result.form && (result.answer.kind === 'metric' || result.answer.kind === 'record')) previous = { question: line, form: result.form };
      } catch (e) {
        failure = e;
        console.error(`\nError: ${e instanceof Error ? e.message : String(e)}\n`);
      }
      log.write(chatId, line, loadConfig().chatModel, result, failure, 'cli');
    }
  } finally {
    rl.close();
  }
}
