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
 * A dashboard page's domain set. Every page first picks its domains, then counts them per status (its cards), so the
 * same status card shows a different number on each page. An answer is page scope × metric × filters.
 */
export interface Page {
  id: string;
  label: string;
  /** Words that name the page (not a status): "r&d tasks page", "r&d domains". */
  aliases: readonly string[];
  /** The page's rule in plain words. */
  description: string;
  /** Dashboard file and function the rule is copied from. */
  source: string;
  /** Stages that select the page's domains; they run before the metric's stages. Empty = every domain. */
  stages: Document[];
  /** The stages read "_task.*". */
  needsTask?: boolean;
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
}
