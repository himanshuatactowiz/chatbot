/**
 * The metric catalog: every business number the bot can answer, defined once in code. The prompt, the form schema,
 * the "what can I ask?" list, the README table and the tests are all built from it. To support a new question,
 * add a metric here (and a truth test in tests/metrics.test.ts), never a prompt rule.
 */
import { DATE_FIELDS, DIMENSIONS } from './dimensions.js';
import { DISTINCT } from './distinct.js';
import { DOMAIN_METRICS } from './domains.js';
import { OPERATION_METRICS } from './operations.js';
import { REPORT_METRICS } from './reports.js';
import { TASK_METRICS, USER_METRICS } from './tasks.js';
import type { DateField, Dimension, Metric } from './types.js';

export const METRICS: readonly Metric[] = [...DOMAIN_METRICS, ...TASK_METRICS, ...USER_METRICS, ...REPORT_METRICS, ...OPERATION_METRICS]
  .map((m): Metric => { const distinct = DISTINCT[m.id]; return distinct ? { ...m, distinct } : m; });

const byId = new Map(METRICS.map((m) => [m.id, m]));
export const getMetric = (id: string): Metric | undefined => byId.get(id);

/** The metric that counts every row of a unit, with no rule of its own (Metric.base). */
export const baseOf = (unit: string): Metric | undefined => METRICS.find((m) => m.base && m.unit === unit);
export const METRIC_IDS = METRICS.map((m) => m.id);

/** Dimensions a metric can be filtered or grouped by: its collection's, plus any its stages compute. */
export function dimsOf(m: Metric): Record<string, Dimension> {
  return { ...DIMENSIONS[m.collection], ...(m.extraDims ?? {}) };
}

export function datesOf(m: Metric): Record<string, DateField> {
  return DATE_FIELDS[m.collection];
}

/** Every dimension id used by any metric (the form schema's enum for groupBy and filter keys). */
export const DIM_IDS = [...new Set(METRICS.flatMap((m) => Object.keys(dimsOf(m))))];
