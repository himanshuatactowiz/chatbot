import { randomUUID } from 'node:crypto';
import type { Turn, TurnMeta } from '../graph/graph.js';

const MAX_TURNS = 12; // messages kept (6 exchanges)
const TTL_MS = 2 * 60 * 60 * 1000;

interface Session { turns: Turn[]; lastUsed: number }

/** In-memory only: nothing is written to disk, and a server restart clears everything. */
export class Sessions {
  private readonly map = new Map<string, Session>();

  constructor() {
    setInterval(() => this.sweep(), 10 * 60 * 1000).unref();
  }

  static newId(): string {
    return randomUUID();
  }

  history(id: string): Turn[] {
    const s = this.map.get(id);
    if (s) s.lastUsed = Date.now();
    return s ? [...s.turns] : [];
  }

  /** `meta` (the answer's queries and a result digest) lets the planner build on this answer in follow-ups. */
  add(id: string, user: string, assistant: string, meta?: TurnMeta): void {
    const s = this.map.get(id) ?? { turns: [], lastUsed: Date.now() };
    s.turns.push({ role: 'user', content: user }, { role: 'assistant', content: assistant, ...(meta ? { meta } : {}) });
    s.turns = s.turns.slice(-MAX_TURNS);
    s.lastUsed = Date.now();
    this.map.set(id, s);
  }

  clear(id: string): void {
    this.map.delete(id);
  }

  private sweep(): void {
    const cutoff = Date.now() - TTL_MS;
    for (const [id, s] of this.map) if (s.lastUsed < cutoff) this.map.delete(id);
  }
}

/** Runs jobs one at a time (a CPU-only local model can't serve several questions at once). */
export class Queue {
  private tail: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  get length(): number {
    return this.waiting;
  }

  run<T>(job: () => Promise<T>): Promise<T> {
    this.waiting++;
    const result = this.tail.then(job, job);
    this.tail = result.then(() => undefined, () => undefined).finally(() => { this.waiting--; });
    return result;
  }
}
