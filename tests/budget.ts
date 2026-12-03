/**
 * Token limits (no model, no database): prompt fitting, the token estimate, cut-off detection and continuation, the
 * short "previous answer", and the new settings. A tiny fake Ollama server stands in for the model, so the real
 * client code (ChatOllama → /api/chat) runs, including done_reason "length".
 * Run: npx tsx tests/budget.ts
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HumanMessage } from '@langchain/core/messages';
import { ModelConfigSchema } from '../src/config/schema.js';
import { estimateTokens, fitPrompt, observePrompt, resetEstimate } from '../src/llm/budget.js';
import { CONTINUE_PROMPT, chatCall, chatStream } from '../src/llm/ollama.js';
import { previousContext, type Turn } from '../src/graph/graph.js';

let failed = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${detail}`}`); };

// ---------------------------------------------------------------- fitPrompt
resetEstimate();
const x = (n: number): string => 'x'.repeat(n);
const parts = [
  { name: 'rules', variants: [x(3200)] }, // ~1000 tokens, never shrinks
  { name: 'examples', variants: [x(3200), x(1600), x(320)] },
  { name: 'previous', variants: [x(1600), x(320)] },
];
const steps = ['examples', 'previous', 'examples'];
let f = fitPrompt(parts, steps, 5000);
check('fits untouched when there is room', f.fits && f.trimmed.length === 0 && f.estTokens === 2500, JSON.stringify(f.trimmed));
f = fitPrompt(parts, steps, 2100);
check('shrinks the first step only, as far as needed', f.fits && f.trimmed.join('|') === 'examples 0 → 1', f.trimmed.join('|'));
f = fitPrompt(parts, steps, 1300);
check('then the next steps, in order', f.fits && f.trimmed.join('|') === 'examples 0 → 1|previous 0 → 1|examples 1 → 2', f.trimmed.join('|'));
check('parts not in steps never shrink', f.text['rules']?.length === 3200);
f = fitPrompt(parts, steps, 900);
check('reports fits=false when even the minimum is too big', !f.fits && f.trimmed.length === 3 && f.estTokens > 900);

// ---------------------------------------------------------------- estimate learns, only upwards
resetEstimate();
const before = estimateTokens(x(3200));
observePrompt(3200, 500); // fewer tokens than estimated (e.g. KV cache reuse) -> ignored
check('estimate never goes down', estimateTokens(x(3200)) === before);
observePrompt(1000, 900); // too short a sample -> ignored
check('ignores short samples', estimateTokens(x(3200)) === before);
observePrompt(3200, 1600); // real tokenizer is denser -> learn it
check('learns a denser tokenizer', estimateTokens(x(3200)) === 1600, String(estimateTokens(x(3200))));
resetEstimate();

// ---------------------------------------------------------------- settings
const cfg0 = ModelConfigSchema.parse({});
check('defaults: plannerMaxTokens 2048, summaryMaxTokens 400, maxContinuations 2',
  cfg0.plannerMaxTokens === 2048 && cfg0.summaryMaxTokens === 400 && cfg0.maxContinuations === 2);
check('rejects plannerMaxTokens below 256', !ModelConfigSchema.safeParse({ plannerMaxTokens: 100 }).success);
check('rejects maxContinuations above 5', !ModelConfigSchema.safeParse({ maxContinuations: 9 }).success);

// ---------------------------------------------------------------- fake Ollama: cut-off + continuation
interface Seen { messages: { role: string; content: string }[]; numPredict: number | undefined }
const seen: Seen[] = [];
/** Replies queued per request: [text, done_reason]. */
let replies: [string, 'stop' | 'length'][] = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const j = JSON.parse(body || '{}') as { messages?: Seen['messages']; stream?: boolean; options?: { num_predict?: number } };
    seen.push({ messages: j.messages ?? [], numPredict: j.options?.num_predict });
    const [text, reason] = replies.shift() ?? ['', 'stop'];
    const base = { model: 'fake', created_at: new Date().toISOString() };
    const done = { ...base, message: { role: 'assistant', content: '' }, done: true, done_reason: reason, eval_count: text.length, prompt_eval_count: 10, total_duration: 1, eval_duration: 1 };
    if (j.stream === false) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ...done, message: { role: 'assistant', content: text } })); return; }
    res.setHeader('content-type', 'application/x-ndjson');
    for (const w of text.match(/\S+\s*/g) ?? []) res.write(JSON.stringify({ ...base, message: { role: 'assistant', content: w }, done: false }) + '\n');
    res.end(JSON.stringify(done) + '\n');
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const cfg = ModelConfigSchema.parse({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, chatModel: 'fake' });

try {
  replies = [['{"route": "data", "quer', 'length']];
  const r = await chatCall('understand', cfg, [new HumanMessage('q')], { numPredict: 300 });
  check('chatCall reports a cut-off reply (done_reason length)', r.truncated && r.text.startsWith('{"route"'), JSON.stringify(r));
  check('chatCall sends the reply cap as num_predict', seen.at(-1)?.numPredict === 300, String(seen.at(-1)?.numPredict));
  replies = [['{"route": "data"}', 'stop']];
  check('chatCall: a finished reply is not truncated', !(await chatCall('understand', cfg, [new HumanMessage('q')])).truncated);

  seen.length = 0;
  replies = [['The first part of the answer ', 'length'], ['and the rest of it.', 'stop']];
  let streamed = '';
  const out = await chatStream('answer', cfg, [new HumanMessage('explain')], { continuations: 2 }, (t) => { streamed += t; });
  check('cut-off stream is continued and joined', out === 'The first part of the answer and the rest of it.', out);
  check('continued tokens stream too', streamed === out);
  const second = seen[1]?.messages ?? [];
  check('continuation sends the partial reply back, then the continue prompt',
    seen.length === 2 && second.at(-2)?.role === 'assistant' && second.at(-2)?.content === 'The first part of the answer ' && second.at(-1)?.content === CONTINUE_PROMPT,
    JSON.stringify(second.slice(-2)));

  seen.length = 0;
  replies = [['one ', 'length'], ['two ', 'length'], ['three ', 'length'], ['four', 'stop']];
  const capped = await chatStream('answer', cfg, [new HumanMessage('q')], { continuations: 2 });
  check('stops after maxContinuations rounds', seen.length === 3 && capped === 'one two three ', `${seen.length} calls: ${capped}`);

  seen.length = 0;
  replies = [['cut ', 'length']];
  await chatStream('answer', cfg, [new HumanMessage('q')], {});
  check('no continuation unless asked', seen.length === 1);
} finally {
  server.close();
}

// ---------------------------------------------------------------- previous answer: full and short
const meta = { queries: [{ collection: 'domains', pipeline: [{ $match: { status: 'x'.repeat(3000) } }] }], digest: 'd'.repeat(2000) };
const history = [
  { role: 'user', content: 'first question' }, { role: 'assistant', content: 'a1' },
  { role: 'user', content: 'second question' }, { role: 'assistant', content: 'a2' },
  { role: 'user', content: 'how many domains are pending' }, { role: 'assistant', content: 'a3', meta },
] as unknown as Turn[];
const full = previousContext(history) ?? '';
const short = previousContext(history, true) ?? '';
check('full previous answer lists the earlier questions', full.includes('Earlier questions in this chat') && full.includes('"first question"; "second question"'), full.slice(0, 160));
check('short previous answer drops them and is much smaller', !short.includes('Earlier questions') && short.includes('how many domains are pending') && short.length < full.length / 2, `${short.length} vs ${full.length}`);

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exitCode = failed ? 1 : 0;
