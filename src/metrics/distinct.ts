/**
 * How metrics that sound alike differ, by metric id: shown to the model next to each metric it may choose
 * (understand.ts), never embedded (match.ts embeds label, aliases and description only), so a note about the other
 * metric does not pull this one closer to it. Each note names the metric to use instead, by its label.
 *
 * Add a note when test:forms shows the model choosing between two metrics that both fit the words; a note says what
 * the rule counts, never which words the user typed.
 */
export const DISTINCT: Record<string, string> = {
  total: 'Every domain, whatever its status. Use it when the question puts no rule of its own on the domains, only filters (developer, department, sales outcome, a date…).',
  open: 'Every unfinished domain (any status except submitted and Terminated). The single status "pending" is Pending; domains late now are Currently in delay.',
  pending: 'Only the exact status "pending". Every unfinished domain, whatever its status, is Open domains.',
  delayed: 'Only the exact status "delayed" (the Delayed card). Domains late right now, whatever their status, are Currently in delay.',
  currently_delayed: 'Domains still being worked on that are late now (past target date, or delayed). Domains already finished late are Completed after target date or Submitted delayed.',
  completed_after_target: 'Only domains already finished, after their target date. Unfinished domains past their deadline now are Currently in delay.',
  submitted_delayed: 'Delivered (submitted) domains that were late: delayed at some point or finished after the target date. Undelivered domains late now are Currently in delay.',
  submitted_on_time: 'Delivered (submitted) domains that were never late. Every delivered domain is Submitted.',
  submitted: 'Every delivered / completed domain (status submitted). Project posted is only the feasible ones posted to the client after a sale.',
  project_posted: 'Only feasible delivered domains posted to the client (a won sale). Every delivered domain is Submitted.',
  review_pending: 'Only the exact status ReviewPending, a review step that is not waiting for QA. Waiting for QA is QA Pending; any QA status is Currently in QA.',
  qa_pending: 'Only the exact status QA Pending: waiting for QA to start. Any QA status is Currently in QA.',
  submitted_for_qa: 'Only the exact status Submitted For QA right now. Every domain that ever went to QA is the filter Went through QA.',
  in_qa_now: 'Any QA status right now (QA Pending, Submitted For QA, Assigned, QA Running, Revised File, QA Doubt, QA Fail, QA Reject). One exact QA status is its own metric.',
  rejected: 'Only the exact domain status Rejected. QA rejecting a domain is QA Reject; domains sent back to developers (with a count) are Rejected domains (with count).',
  qa_reject: 'Only the exact status QA Reject: QA rejected the domain. The separate domain status Rejected is Rejected.',
  domain_rejections: 'Domains sent back to their developer at least once, any status now, with how many times. QA rejecting a domain is QA Reject.',
  reopened: 'Reopened domains not yet submitted again. Domains reopened at any time, whatever their status, are Ever reopened; reopened task records (projects) are Reopened tasks.',
  ever_reopened: 'Domains reopened at any time, whatever their status now. Reopened domains still open are Reopened.',
  reopened_tasks: 'Task records (projects) that were reopened. Reopened work items ("reopened tasks" meaning domains) are Reopened.',
  tasks: 'Task records (projects). Tasks asked with a domain status or state (open, pending, in QA, delayed…) count domains, not this.',
  tasks_completed: 'Task records (projects) with a completion date. Domains completed or delivered are Submitted, or All domains with the completed date for a period.',
  tasks_not_completed: 'Task records (projects) without a completion date. Unfinished domains are Open domains.',
  feasible: 'Feasible delivered domains. One sales outcome (Lost, In discussion, Project on board…) is a Sales outcome filter on this metric.',
  no_sales_outcome: 'Only feasible domains whose sales outcome is not set yet. Any specific stored outcome (Lost, In discussion…) is Feasible with a Sales outcome filter.',
  yet_to_assign: 'Only the exact status YetToAssign. Active domains of any status with no developer are Unassigned developer domains.',
  unassigned_dev: 'Active domains of any status with no developer. The single status YetToAssign is Yet To Assign.',
  in_rnd: 'Only the exact status in-R&D now. R&D domains in general (R&D task, in R&D now or before) are the filter R&D work.',
  qa_rounds: 'The QA Dashboard numbers: QA rounds, pass rate, per QA person. Every stored QA record by outcome is QA records.',
  qa_records: 'Raw stored QA records by their outcome. QA Dashboard numbers and pass rate are QA dashboard rounds.',
  escalated: 'Domains covered by an open escalation (counts domains). The escalations themselves are Open escalations.',
  open_escalations: 'Escalations themselves (status Open). Domains under an open escalation are Escalated.',
  people: 'User accounts. Developers, TLs… are a Role filter; active people are the Active filter.',
};
