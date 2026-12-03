/**
 * Document search: for questions about what projects say (descriptions, scope, requirements) that no metric answers.
 * Retrieves the closest records from the vector index and lets the model answer from them. These answers are
 * labelled as coming from the documents: they are not verified counts.
 */
import type { Config } from '../config.js';
import { chatStream, embed } from '../llm.js';
import type { StoredDoc } from '../types.js';
import { search, type SearchHit } from './store.js';

const PROMPT = `You answer questions about an internal Task Management system (web-data-extraction projects) from the records given.
A task/project has a code like RD-001; a domain is a website under a task.
Use ONLY the records. Never invent names, numbers, dates or codes. Do not count records: the records are a sample, not all data. If the records do not answer the question, say so in one sentence. Be concise.`;

export async function searchDocs(cfg: Config, docs: readonly StoredDoc[], question: string, onToken: (t: string) => void, signal?: AbortSignal): Promise<{ text: string; hits: SearchHit[] }> {
  const [vector] = await embed(cfg, [question], 'query');
  const hits = search(docs, vector ?? [], cfg.retrievalTopK, cfg.minScore);
  if (!hits.length) return { text: '', hits };
  let budget = cfg.maxContextChars;
  const context: string[] = [];
  for (const h of hits) {
    const t = `### ${h.doc.title}\n${h.doc.text}`;
    if (t.length > budget) break;
    context.push(t);
    budget -= t.length;
  }
  const text = await chatStream(cfg, [
    { role: 'system', content: PROMPT },
    { role: 'user', content: `Records:\n\n${context.join('\n\n')}\n\nQuestion: ${question}` },
  ], onToken, signal);
  return { text, hits };
}
