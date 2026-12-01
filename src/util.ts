import { createHash } from 'node:crypto';
import type { Raw } from './types.js';

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export function str(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'string') return v.trim() === '' ? undefined : v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
}

export function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : v === null || v === undefined ? [] : [v];
}

export function obj(v: unknown): Raw {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Raw) : {};
}

/** ObjectId / string -> hex string (undefined if not id-like). */
export function idStr(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'string') return v;
  if (typeof v === 'object' && 'toHexString' in v && typeof (v as { toHexString: unknown }).toHexString === 'function') {
    return (v as { toHexString(): string }).toHexString();
  }
  return undefined;
}

export function date(v: unknown): string | undefined {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  return undefined;
}

/** "Key: value" line, or empty string when the value is missing. */
export function line(label: string, value: unknown): string {
  if (Array.isArray(value)) {
    const items = value.map((x) => str(x)).filter((x): x is string => x !== undefined);
    return items.length ? `${label}: ${items.join(', ')}` : '';
  }
  const s = str(value);
  return s === undefined ? '' : `${label}: ${s}`;
}

export function join(lines: string[]): string {
  return lines.filter((l) => l !== '').join('\n');
}

export function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

/** Cleans variants like "Task Submitted " so the log is consistent. */
export const clean = (s: string | undefined): string | undefined => s?.replace(/\s+/g, ' ').trim();
