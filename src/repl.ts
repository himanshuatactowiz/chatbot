/** Terminal chat (npm run cli). Same flow as the web page; /form shows the form the model filled. */
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { ask, type AskResult, type Context, type Previous } from './ask.js';
import { loadConfig } from './config.js';
import { ChatLog } from './server/chatlog.js';
import { compactForm } from './understand/form.js';

export async function runRepl(ctx: Context): Promise<void> {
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
