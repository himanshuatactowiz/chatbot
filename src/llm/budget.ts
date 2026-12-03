/**
 * Prompt budget. Ollama does not reject a prompt that is longer than num_ctx: it silently drops text from the
 * BEGINNING, which for the planner is the rules. So before a call the prompt is measured and, if prompt + reply cap
 * would not fit in the context window, the least important parts are shrunk first (the way hosted chat products
 * compact long conversations), and every step is reported.
 *
 * Token counts are estimated from characters. The ratio starts conservative and learns from the real prompt token
 * counts Ollama reports (only ever upwards: a call that reused the KV cache reports fewer tokens, never more).
 */

/** Share of num_ctx a prompt plus its reply cap may use (the rest is safety margin for the estimate). */
export const CONTEXT_SHARE = 0.9;

let tokensPerChar = 1 / 3.2; // English + JSON averages ~3.5-4 chars/token on Qwen / Llama tokenizers: start below that

export const estimateTokens = (text: string): number => Math.ceil(text.length * tokensPerChar);

/** Learns from a real call: `chars` of prompt that Ollama counted as `promptTokens`. */
export function observePrompt(chars: number, promptTokens: number | undefined): void {
  if (!promptTokens || chars < 2000) return;
  const r = promptTokens / chars;
  if (r > tokensPerChar && r < 0.7) tokensPerChar = r;
}

/** For tests. */
export const resetEstimate = (): void => { tokensPerChar = 1 / 3.2; };

/** One shrinkable piece of a prompt: its variants from fullest to smallest (the last one is the minimum). */
export interface PromptPart { name: string; variants: string[] }

export interface Fitted {
  /** Chosen text per part name. */
  text: Record<string, string>;
  /** What was shrunk, in order, e.g. "examples 5 → 3". */
  trimmed: string[];
  estTokens: number;
  fits: boolean;
}

/**
 * Picks variants so the parts fit in `limit` tokens. `steps` is the order in which parts give up a variant
 * (least important first); a part may appear several times (examples 5 → 3, later 3 → 1). Parts not in `steps`
 * are never shrunk. Stops at the first step that makes it fit.
 */
export function fitPrompt(parts: PromptPart[], steps: string[], limit: number, label: (name: string, from: number, to: number) => string = (n, a, b) => `${n} ${a} → ${b}`): Fitted {
  const level = Object.fromEntries(parts.map((p) => [p.name, 0])) as Record<string, number>;
  const byName = new Map(parts.map((p) => [p.name, p]));
  const total = (): number => parts.reduce((n, p) => n + estimateTokens(p.variants[level[p.name] ?? 0] ?? ''), 0);
  const trimmed: string[] = [];
  let est = total();
  for (const name of steps) {
    if (est <= limit) break;
    const p = byName.get(name);
    const at = level[name] ?? 0;
    if (!p || at >= p.variants.length - 1) continue;
    level[name] = at + 1;
    trimmed.push(label(name, at, at + 1));
    est = total();
  }
  return { text: Object.fromEntries(parts.map((p) => [p.name, p.variants[level[p.name] ?? 0] ?? ''])), trimmed, estTokens: est, fits: est <= limit };
}

/** The prompt cannot fit even at its minimum: answer this instead of sending a prompt Ollama would cut. */
export class PromptTooLargeError extends Error {}
