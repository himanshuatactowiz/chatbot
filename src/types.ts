export type DocType =
  | 'task' | 'domain' | 'user' | 'qa' | 'timeline' | 'annotation' | 'poc'
  | 'role' | 'kpi' | 'target' | 'qarules' | 'qareport';

/** One unit of retrievable text, built by resolving ids to names across collections. */
export interface IndexedDoc {
  /** Stable id: `${type}:${sourceId}` */
  id: string;
  type: DocType;
  /** Short label shown in /sources, e.g. "RD-001 – New Project" */
  title: string;
  /** Human-readable text that is embedded and given to the LLM. */
  text: string;
}

export interface StoredDoc extends IndexedDoc {
  hash: string;
  vector: number[];
}

export interface StoredIndex {
  version: 1;
  embedModel: string;
  builtAt: string;
  docs: StoredDoc[];
}

/** Loose shape for documents coming from Mongo (projected, so fields may be missing). */
export type Raw = Record<string, unknown>;
