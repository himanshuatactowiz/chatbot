/**
 * Business definitions — the ONE place that says what everyday words mean in this database.
 * Tools, the glossary, the extractor, the quick routes and the planner prompt all read from here, so a
 * definition can't drift between them. Change a meaning here and every path follows.
 *
 * Data quirks these definitions encode (worth fixing at the source; the app only reads the DB):
 *  - Active development is stored under two domain statuses: "Under-Development" and "in-progress".
 *  - Tasks have no status. A task is complete when it has a completeDate; domain statuses live on domains.
 *  - The "delayed" status is barely used (1 domain); people saying "late"/"delayed" mean past the target date.
 */

/** Domain statuses that mean the work on the domain is finished (delivered or stopped). */
export const FINISHED_DOMAIN_STATUSES = ['submitted', 'Terminated'] as const;

/** Mongo condition for a domain that is still open. */
export const OPEN_DOMAIN = { status: { $nin: [...FINISHED_DOMAIN_STATUSES] } };

/** Mongo condition for a task that is not completed (no completion date). */
export const OPEN_TASK = { completeDate: null };

/**
 * Phrases that mean a GROUP of stored values. Checked before single values; typing a stored value exactly
 * (e.g. "Under-Development") still selects only that value. Keyed by Mongo field path.
 */
export const CONCEPTS: Record<string, { name: string; values: string[]; phrases: string[] }[]> = {
  status: [
    {
      name: 'under development',
      values: ['Under-Development', 'in-progress'],
      phrases: ['under development', 'in development', 'developing', 'being developed', 'being built', 'in progress', 'ongoing', 'wip', 'work in progress', 'being worked on', 'active development', 'in dev'],
    },
  ],
};

/**
 * Words about TIME, not a stored status: they mean "target date has passed and the domain is still open".
 * Answered by the delayed_or_overdue_domains tool; never matched to the "delayed" status value.
 */
export const OVERDUE_PHRASES = ['overdue', 'over due', 'late', 'running late', 'delayed', 'behind schedule', 'past due', 'past the deadline', 'missed the deadline', 'missed deadline'];

/** Words about completion of a TASK: decided by completeDate, never by a domain status. */
export const TASK_COMPLETION_PHRASES = ['completed', 'complete', 'finished', 'done', 'closed', 'delivered', 'submitted'];

// The definitions the query model works with (segments such as overdue / under_development, metrics) are in
// semantic/model.ts and are built from the constants above.
