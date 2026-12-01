import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { CONFIG_KEYS, CONFIG_PATH, loadConfig, resetConfig, setConfigValue } from '../config/loader.js';
import { perfSummary } from '../perf/metrics.js';
import { randomUUID } from 'node:crypto';
import { ask, type AskResult, type Turn, type buildGraph } from '../graph/graph.js';
import { ChatLog } from '../server/chatlog.js';

const HELP = `Commands:
  /config                 show current model settings (live, re-read from ${CONFIG_PATH})
  /set <key> <value>      change a setting instantly, e.g. /set temperature 0.7 | /set chatModel llama3.2:3b
  /reset                  restore defaults
  /sources on|off         show/hide the tool calls and retrieved records used for each answer
  /reindex                re-sync the index with the database now
  /help, /exit
Settings: ${CONFIG_KEYS.join(', ')}`;

export interface ReplHooks {
  reindex: () => Promise<void>;
}

export async function runRepl(graph: ReturnType<typeof buildGraph>, hooks: ReplHooks): Promise<void> {
  const rl = createInterface({ input: stdin, output: stdout });
  const chatLog = new ChatLog();
  const chatId = randomUUID(); // one log file per CLI session
  let turns: Turn[] = []; // conversation memory for follow-ups ("and On-Hold?", "why?")
  console.log(`\nAsk anything about tasks, domains, people, QA… (type /help for commands)\n`);
  try {
    for (;;) {
      let line: string;
      try { line = (await rl.question('you> ')).trim(); } catch { break; }
      if (!line) continue;
      if (line === '/exit' || line === '/quit') break;
      if (line.startsWith('/')) { await command(line, hooks); continue; }

      const started = Date.now();
      let status = '';
      let res: AskResult | undefined;
      let failure: unknown;
      try {
        process.stdout.write('bot> ');
        res = await ask(graph, line, {
          onToken: (t) => process.stdout.write(t),
          onStatus: (m) => { status = m; process.stdout.write(`\r\x1b[2Kbot> \x1b[90m(${m})\x1b[0m\r\x1b[2Kbot> `); },
        }, turns);
        turns = [...turns, { role: 'user' as const, content: line }, { role: 'assistant' as const, content: res.answer, ...(res.meta ? { meta: res.meta } : {}) }].slice(-12);
        process.stdout.write('\n');
        const cfg = loadConfig();
        if (cfg.showSources) printSources(res);
        console.log(`\x1b[90m[${res.route}, ${((Date.now() - started) / 1000).toFixed(1)}s, model ${cfg.chatModel}, temp ${cfg.temperature}]${res.perf ? `\n[${perfSummary(res.perf)}]` : ''}\x1b[0m\n`);
      } catch (e) {
        failure = e;
        process.stdout.write('\n');
        console.error(`Error${status ? ` while ${status}` : ''}: ${e instanceof Error ? e.message : String(e)}\n`);
      }
      chatLog.write(chatId, { question: line, result: res, error: failure, seconds: Math.round((Date.now() - started) / 100) / 10, model: loadConfig().chatModel }, 'cli');
    }
  } finally {
    rl.close();
  }
}

function printSources(res: Awaited<ReturnType<typeof ask>>): void {
  for (const r of res.toolRuns) {
    console.log(`\x1b[90m  tool ${r.tool} ${JSON.stringify(r.args)}\n    -> ${r.error ? 'ERROR ' + r.error : JSON.stringify(r.output).slice(0, 600)}\x1b[0m`);
  }
  for (const h of res.hits) console.log(`\x1b[90m  doc ${h.score.toFixed(2)} [${h.doc.type}] ${h.doc.title}\x1b[0m`);
}

async function command(line: string, hooks: ReplHooks): Promise<void> {
  const [cmd = '', ...rest] = line.split(/\s+/);
  try {
    switch (cmd) {
      case '/help': console.log(HELP); break;
      case '/config': console.log(JSON.stringify(loadConfig(), null, 2)); break;
      case '/reset': resetConfig(); console.log('Config reset to defaults.'); break;
      case '/set': {
        const [key, ...val] = rest;
        if (!key || val.length === 0) { console.log('Usage: /set <key> <value>'); break; }
        const cfg = setConfigValue(key, val.join(' '));
        console.log(`${key} = ${JSON.stringify((cfg as Record<string, unknown>)[key])}  (applies to the next question)`);
        break;
      }
      case '/sources': {
        const on = rest[0] === 'on';
        setConfigValue('showSources', String(on));
        console.log(`showSources = ${on}`);
        break;
      }
      case '/reindex': await hooks.reindex(); break;
      default: console.log(`Unknown command ${cmd}. Type /help.`);
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
  }
}
