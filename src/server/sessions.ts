/**
 * In-memory chat sessions: each keeps the last question and its form, so a follow-up ("and for Ajay?") starts from
 * it. Nothing is written to disk; a restart clears everything.
 */
import type { Previous } from '../ask.js';

const TTL_MS = 2 * 60 * 60 * 1000;

export class Sessions {
  private readonly map = new Map<string, { previous?: Previous; at: number }>();

  constructor() { setInterval(() => this.sweep(), 10 * 60 * 1000).unref(); }

  previous(id: string): Previous | undefined { return this.map.get(id)?.previous; }

  set(id: string, previous: Previous | undefined): void { this.map.set(id, { ...(previous ? { previous } : {}), at: Date.now() }); }

  clear(id: string): void { this.map.delete(id); }

  private sweep(): void {
    const cutoff = Date.now() - TTL_MS;
    for (const [id, s] of this.map) if (s.at < cutoff) this.map.delete(id);
  }
}

/** Runs questions one at a time (a local model serves one question at a time). */
export class Queue {
  private tail: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  get length(): number { return this.waiting; }

  run<T>(job: () => Promise<T>): Promise<T> {
    this.waiting++;
    const result = this.tail.then(job, job);
    this.tail = result.then(() => undefined, () => undefined).finally(() => { this.waiting--; });
    return result;
  }
}
