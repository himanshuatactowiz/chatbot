import type { Document } from 'mongodb';

export type Collection =
  | 'domains'
  | 'tasks'
  | 'users'
  | 'qadatas'
  | 'pocs'
  | 'annotations'
  | 'activitylogs'
  | 'kpisnapshots'
  | 'teamkpitargets';

/**
 * How a filter value is turned into a MongoDB condition:
 *   user  a person's name  -> the user's _id      task  a project code -> the task's _id
 *   enum  a stored value, matched exactly after fuzzy resolution against the real values
 *   bool  yes / no
 */
export type DimKind = 'user' | 'task' | 'enum' | 'bool' | 'number' | 'date';

export interface Dimension {
  label: string;
  /** Field path on the metric's rows (after its stages). "_task.*" needs the domain's task joined. */
  path: string;
  kind: DimKind;
  /** The field holds a list (developers, TLs): grouping unwinds it, so a shared record counts for each value. */
  array?: boolean;
  /** For enum dimensions with a short fixed list: shown to the model and used to resolve the user's words. */
  values?: readonly string[];
  /** Domain words / phrases per enum value, used by hints to recognise values in the question. */
  synonyms?: Record<string, readonly string[]>;
  /** Words for the prompt, e.g. "TL", "team lead". */
  hint?: string;
  /** A field no record stores: these stages compute it (at `path`); they run only when a question uses the field. */
  compute?: Document[];
  /** The compute stages read "_task.*". */
  needsTask?: boolean;
  /** The computed field's rule in plain words, shown in "Counted as". */
  rule?: string;
}

export interface DateField { label: string; path: string }

export interface Measure {
  id: string;
  label: string;
  /** 'count' (default) counts rows where `when` is true; 'sum' / 'avg' aggregate numeric `expr`. */
  kind?: 'count' | 'sum' | 'avg';
  /** Boolean expression on a row: the measure counts the rows where it is true. */
  when?: Document;
  /** Numeric expression on a row for 'sum' or 'avg'. */
  expr?: Document | string;
  /** How to format the number in answers (default 'number'; 'ms_hours' converts milliseconds to hours). */
  format?: 'number' | 'ms_hours';
}

/**
 * A second count shown under a count answer: the same question asked of another metric. QA statuses use it so a
 * domain's current status ("QA Pass now: 0") comes with the QA-round history ("QA rounds passed: 782").
 */
export interface Companion {
  metric: string;
  /** Filters added to the companion (field id -> value as a user would write it). */
  filters?: Record<string, string>;
  label: string;
}

export interface Metric {
  id: string;
  label: string;
  collection: Collection;
  /** Words people use for it; matched against the question (shortlist) and shown to the model. */
  aliases: readonly string[];
  /** The rule in plain words: shown with every answer ("Counted as …"). */
  description: string;
  /** Where the rule comes from (dashboard file and function), for auditing. */
  source: string;
  /** Stages that select (and, for reports, shape) the metric's rows. Filters, periods and grouping come after. */
  stages: Document[];
  /** The stages read "_task.*": the domain's task is joined (once) before them. */
  needsTask?: boolean;
  /** Date the period applies to when the question doesn't say which. */
  defaultDate: string;
  /** Extra columns counted alongside the rows (report metrics). */
  measures?: readonly Measure[];
  /** A measure shown as a percentage of the rows, e.g. QA pass rate = passed / rounds. */
  rate?: { measure: string; label: string };
  /** Dimensions only this metric has (fields its stages compute). */
  extraDims?: Record<string, Dimension>;
  /** What one row is called in answers ("domains", "tasks", "QA rounds"...). */
  unit: string;
  /**
   * Every row of its unit, with no rule of its own (All domains, Tasks, People…): at most one per unit. When the
   * question's conditions all became filters (or the period's date), this is the metric they apply to (verify.ts).
   */
  base?: boolean;
  /**
   * How it differs from the metrics closest to it ("not the QA verdict: that is QA Reject"). Shown to the model when it
   * chooses, never embedded: text about the other metric would pull this one closer to it in the matching.
   */
  distinct?: string;
  /** Another count shown beside a count answer. */
  companion?: Companion;
}
