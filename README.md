# TMS chatbot

Answers questions about the ACT Task Management System (tasks, domains, people, QA) from its MongoDB database, with
a local model (Ollama).

## How it works: intent first, then a form, code computes the number

The model never writes a database query. Every business number is defined once, in code, as a **metric**
(`src/metrics/`), ported from the TMS dashboard's own backend rules. Each question becomes a small form:

```json
{ "intent": "metric", "metric": "currently_delayed", "filters": [{"field": "developer", "value": "Ajay Chauhan"}],
  "period": "last_month", "groupBy": "", "show": "count" }
```

Nothing matches the question's words against word lists. The model first says what the user wants (step 1); code
finds the catalog entries that mean the same, by embeddings (step 2); the model then picks only among those (step 3),
with a JSON schema built for that question, so it cannot name a metric or field that is not a candidate. Code checks
the choice by structure (step 4), resolves names, codes and values against the database, builds the pipeline and
writes the answer from a template. A question nothing in the catalog comes close to gets a question back with the
closest options (and is logged to `data/unanswered.jsonl`), never a guess.

```
question
  -> examples         code: the most similar solved questions (tuned test cases and   src/understand/examples.ts
                      config/examples.json), by embedding; shown to read and pick
  -> read             model: kind, count/list/breakdown, things, conditions (each     src/understand/read.ts
                      with the user's own words), names, period, breakdown, ranking,
                      follow-up (no catalog in the prompt)
  -> tidy             code: a name, project code, breakdown or date range the reading  src/understand/read.ts
                      put among the conditions goes where it belongs (people and
                      codes from the database, field labels from the catalog)
  -> match            code: each condition / name / breakdown -> closest metrics,     src/understand/match.ts
                      field values, fields and dates by meaning (embeddings of the
                      reading's phrase and of the user's words, the closer one wins,
                      plus a little BM25 word overlap); only entries of metrics that
                      count the question's "things" (coverMargin, unitMargin,
                      lexicalWeight in config/model.json)
  -> pick             model: one required decision per item, from that item's own     src/understand/understand.ts
                      candidates or "none" (then the bot asks), and the metric; each
                      metric shown with its rule and how it differs from look-alikes
                      (src/metrics/distinct.ts); optionally several picks, and when
                      they disagree the bot asks which was meant (understand.ts)
  -> verify           code: decisions -> form; list, grouping, ranking and period     src/understand/verify.ts
                      set from the reading; with no item naming a metric, the base
                      metric of what is counted (All domains, Tasks, People…) unless
                      the question states a rule; a failing form is asked about
  -> check            form vs catalog; names/values resolved in the database          src/understand/check.ts
  -> route
       metric         build pipeline -> MongoDB -> template answer                     src/metrics/build.ts, run.ts
       record         fixed card for a task / website / person                         src/records.ts
       search         vector search over project records, model answers (labelled)     src/rag/
       clarify        a question back, with options
       unsupported    "I can't answer that yet" + what it can answer
```

Follow-ups are read, not guessed from words: "and for Ajay?" changes the previous form; "which are those 3 tasks" lists
the previous answer. Chat logs (`logs/chats/`) show the reading, the form and every clean-up, so a wrong answer can be
traced to the step that went wrong.

Every answer shows **Understood: …** (metric, filters, period, grouping) and **How this is counted** (the rule and
the dashboard file it comes from), so a wrong interpretation is visible at once.

## Run

```bash
npm install
cp .env.example .env              # MONGO_URI: a read-only user on the SAME database the dashboard uses
ollama pull qwen3:8b && ollama pull nomic-embed-text
npm start                         # web page on http://localhost:47831
npm run cli                       # terminal chat (/form on shows the filled form)
npm run reindex                   # rebuild the document-search index
```

At startup (and in `/api/health`) the bot prints which database it reads and its record counts. If those counts
differ from the dashboard's, the two read different copies of the data and no rule can make the numbers agree.

Settings: `config/model.json` (re-read on every question): `chatModel`, `embedModel`, `numCtx`, `think`,
`formMaxTokens`, … A larger model (e.g. `qwen3:32b`) is a one-line change.

Understanding settings (all optional; defaults in `src/config.ts`):

| Key | Default | What it does |
| --- | --- | --- |
| `examplesK`, `exampleMinScore` | 4, 0.62 | solved questions shown as examples, and how similar they must be (0 = none) |
| `lexicalWeight` | 0.08 | weight of word overlap (BM25, 0..1) added to embedding similarity (0 = embeddings only) |
| `conditionMinScore` | 0.3 (0.6 in `model.json`) | a condition whose closest catalog entry scores below this is asked about, not guessed ("stuck", "critical") |
| `filterSwapMargin` | 0.12 | two conditions chose two metrics: one may become a filter of the other only if that filter scores at most this much below its metric |
| `breakdownMinScore` | 0.6 | a breakdown question whose reading names no field takes the field closest to a phrase of its summary when it scores at least this; otherwise the bot asks what to break down by (0 = off) |
| `pickSamples`, `sampleTemperature`, `agreement` | 1, 0.7, majority | pick N times; extra picks are sampled; disagreement asks the user (`unanimous`: any disagreement asks) |
| `pickThink`, `thinkMaxTokens` | false, 3000 | thinking for the pick step only |
| `readModel`, `pickModel` | "" | a different model for one step (empty = `chatModel`) |

## Adding a question type

1. Add a metric to `src/metrics/domains.ts`, `tasks.ts` or `reports.ts`: id, label, aliases, description, source,
   stages (and measures for report-style metrics). Label, aliases and description are the text that is embedded to
   find it by meaning: describe it the way people ask for it. If it sounds like another metric, add a note to
   `src/metrics/distinct.ts` saying how they differ (shown to the model, never embedded). A metric that counts every
   row of a new unit with no rule of its own gets `base: true`.
2. Add its plain-MongoDB truth to `tests/metrics.test.ts`.
3. Add example questions with their expected form and answer to `tests/cases.json`.
4. Run the tests below, then `npx tsx scripts/metrics-table.ts` and paste the table into this README.

New filter or group-by fields go in `src/metrics/dimensions.ts`; they become available to every metric of that
collection.

## Tests

| Command | Needs | Checks |
| --- | --- | --- |
| `npm test` | MongoDB (pure parts run without) | structural form checks (`tests/verify.test.ts`), catalog integrity, form schema, matching by meaning (stub embedder), periods, pipeline shapes; every metric's count equals a separately written plain-MongoDB truth; every metric runs grouped by each of its fields |
| `npm run test:answers` | MongoDB | every case's expected form answered with no model, checked against its plain-MongoDB expectation (verifies metrics, checks and answers alone) |
| `npm run test:forms` | Ollama + MongoDB | understanding (read + match + pick): the form for every case vs the expected form (tuned and held-out sets reported separately) |
| `npm run test:golden` | Ollama + MongoDB | end to end: the whole bot's answer vs the expectation (tuned and held-out sets reported separately) |

`test:forms` says which step each miss comes from (`stage` in the report), and two rates: **metric offered** (the
expected metric was among what the pick could choose: read + match) and **picked when offered** (the pick). Fix where
it breaks:

- `read`: the reading was wrong (kind, list/count, grouping, period). Add the question with its right form as an
  example (a tuned case in `tests/cases.json`, or `config/examples.json` for one from the chat logs) before touching the
  read prompt.
- `retrieval`: the right metric or filter was never offered: the metric's label, aliases or description.
- `pick`: offered but not chosen: a note in `src/metrics/distinct.ts`, or an example.

Silent wrong is the number that matters most: a wrong number stated with confidence. Rates come with a 95% interval;
with ~100 cases a change of a few cases is noise. To see what a change fixed and broke, case by case:
`npx tsx scripts/compare-forms.ts logs/forms/<before>.json logs/forms/<after>.json`.

The example bank is the tuned cases, so `test:forms` never shows a case its own question (leave-one-out). The
paraphrase bucket is never an example; it is the more honest number. Held-out cases (split `heldout`) are never
examples either: write new ones there, before tuning, to measure the bot on questions nobody tuned for.

All cases live in one file, `tests/cases.json` (QA sheets, dashboard cards, live-log mistakes, core questions; `group` says which). Each has the
question, a plain-MongoDB expectation and the expected form; see `tests/cases.ts`.

## Business rules

Domains of deleted tasks (and their QA records) are left out everywhere, as on the dashboard. "Tasks" questions on
a status or rule count domains (as the dashboard does) and also give the number of distinct tasks.

| id | Metric | Counts | Words people use |
| --- | --- | --- | --- |
| `total` | All domains | Every domain of an existing task (the dashboard Total card). | total, all domains, total domains, all websites, dashboard total |
| `open` | Open domains | Every domain not finished: status is neither submitted nor Terminated (chatbot definition; the dashboard has no Open card). | open, open domains, open tasks, active domains, not finished |
| `pending` | Pending | Domains whose status is exactly "pending" (not every unfinished domain: that is "open"). | pending, pending tasks, pending domains |
| `in_progress` | In-Progress | Domains whose status is exactly "in-progress". | in progress, in-progress, inprogress |
| `delayed` | Delayed | Domains whose status is exactly "delayed" (the Delayed card; everything late right now is "currently in delay"). | delayed, delayed status, delayed card |
| `under_development` | Under Development | Domains whose status is exactly "Under-Development". | under development, under-development, in development, being developed |
| `review_pending` | Review Pending | Domains whose status is exactly "ReviewPending". | review pending, pending review, waiting for review, in review |
| `yet_to_assign` | Yet To Assign | Domains whose status is exactly "YetToAssign". | yet to assign, unassigned, not assigned yet |
| `in_rnd` | In-R&D | Domains whose status is exactly "in-R&D". | in r&d, in-r&d, r&d status, in rnd, in research |
| `on_hold` | On-Hold | Domains whose status is exactly "On-Hold". | on hold, on-hold, onhold, paused |
| `terminated` | Terminated | Domains whose status is exactly "Terminated". | terminated, cancelled, canceled |
| `submitted` | Submitted | Domains whose status is exactly "submitted". | submitted, delivered, completed domains, done |
| `qa_pass` | QA Pass | Domains whose status is exactly "QA Pass" right now; a domain moves on once QA is done. | qa pass, qa passed, passed qa |
| `qa_fail` | QA Fail | Domains whose status is exactly "QA Fail" right now; a domain moves on once QA is done. | qa fail, qa failed, failed qa |
| `qa_doubt` | QA Doubt | Domains whose status is exactly "QA Doubt" right now; a domain moves on once QA is done. | qa doubt |
| `qa_running` | QA Running | Domains whose status is exactly "QA Running" right now; a domain moves on once QA is done. | qa running, qa in progress |
| `qa_pending` | QA Pending | Domains whose status is exactly "QA Pending" right now; a domain moves on once QA is done. | qa pending, waiting for qa |
| `qa_reject` | QA Reject | Domains whose status is exactly "QA Reject" right now; a domain moves on once QA is done. | qa reject, qa rejected |
| `submitted_for_qa` | Submitted For QA | Domains whose status is exactly "Submitted For QA" right now; a domain moves on once QA is done. | submitted for qa, sent for qa, waiting in qa queue |
| `assigned_qa` | Assigned (QA) | Domains whose status is exactly "Assigned" right now; a domain moves on once QA is done. | assigned status, qa assigned |
| `revised_file` | Revised File | Domains whose status is exactly "Revised File" right now; a domain moves on once QA is done. | revised file, file revised |
| `in_qa_now` | Currently in QA | Domains whose status is a QA status right now: QA Pending, Submitted For QA, Assigned, QA Running, Revised File, QA Doubt, QA Fail, QA Reject. | in qa, currently in qa, under qa, in qa now, being reviewed by qa |
| `rejected` | Rejected | Domains whose status is exactly "Rejected". | rejected domains, rejected status |
| `currently_delayed` | Currently in delay | Domains in an active status (delayed, in-progress, Under-Development, Submitted For QA, ReviewPending or a QA status) AND (status delayed OR delayed at least once OR target date passed). | currently in delay, currently delayed, overdue, running late, behind schedule |
| `submitted_delayed` | Submitted delayed | Submitted domains with a developer that were delayed at some point OR completed after their target date. | submitted delayed, submitted late, delivered late, completed late, submit late |
| `submitted_on_time` | Submitted on time | Submitted domains never delayed (delayedCount 0) and completed on or before their target date (or with no target date). | on time, on-time, submitted on time, delivered on time, completed on time |
| `completed_after_target` | Completed after target date | Domains (any status) whose completion date is later than their target date. | completed after target date, completed after their target date, finished after deadline, missed target date |
| `reopened` | Reopened | Reopened domains not yet submitted: reopened (status Reopened, a reopened copy, earlier submissions kept, or its task created by a reopen) and status Reopened, YetToAssign, pending, in-progress, Under-Development or delayed. | reopened, reopened tasks, reopened domains, reopen |
| `ever_reopened` | Ever reopened | Domains that were reopened at some point, whatever their status now. | ever reopened, reopened at any time, reopened before, reopen history, were reopened |
| `escalated` | Escalated | Domains covered by an Open escalation on their task. | escalated, escalated tasks, escalated domains, escalations apply, have open escalations |
| `feasible` | Feasible (submitted) | Submitted domains whose submission says feasible (filter or group by sales outcome for the sales outcome counts). | feasible, feasible domains, feasible tasks, submitted feasible, sales outcomes |
| `not_feasible` | Not feasible | Submitted domains whose submission says not feasible and that are not partially feasible. | not feasible, infeasible, not possible, feasible no |
| `partially_feasible` | Partially feasible | Submitted domains not fully feasible but marked partially feasible. | partially feasible, partial feasible, partly feasible |
| `no_sales_outcome` | No sales outcome yet | Feasible submitted domains whose sales outcome is not set. | no sales outcome, without sales outcome, no outcome yet, sales outcome pending, outcome not set |
| `project_posted` | Project posted | Submitted, feasible domains posted to the client (set when the sales outcome is "Project on board"). | project posted, projects posted, posted to client, project on board, on board |
| `pending_post_to_client` | Pending post to client | Submitted feasible domains not yet posted to the client. | pending post to client, not posted to client, ready to post, unposted feasible |
| `unassigned_dev` | Unassigned developer domains | Active (not submitted or Terminated) domains with no developer assigned yet. | unassigned developer, no developer assigned, without developer, dev not assigned |
| `qa_skipped` | QA skipped domains | Domains where QA was skipped. | qa skipped, skipped qa, without qa |
| `extended_target_date` | Extended target date domains | Domains whose target date was extended at least once (oldTargetDate is set). | extended target date, target date extended, deadline extended |
| `domain_rejections` | Rejected domains (with count) | Domains rejected back to developers at least once (rejectDomainCount > 0), with total rejection count. | domain rejections, rejection count, rejected back to developer, domains with rejections |
| `developer_work_time` | Developer work sessions | Per-developer work timer entries on domains (running, paused, or done), with total logged hours. | developer work time, work timer, hours logged, time spent by developers, dev work hours |
| `tasks` | Tasks (projects) | Task records (one per project code), R&D and Operations. Date filter: the task assign date unless another date is named. | total tasks, total task, all tasks, projects, project codes |
| `tasks_completed` | Completed tasks | Tasks with a completion date. | completed tasks, tasks completed, finished tasks, tasks with completion date |
| `tasks_not_completed` | Tasks not completed | Tasks without a completion date. | tasks not completed, not completed yet, incomplete tasks, tasks without completion date |
| `unassigned_tl` | Tasks without TL | Tasks with no team lead assigned yet (assignedToTL is empty). | unassigned tl, no tl assigned, tasks without tl, tl not assigned |
| `pending_tl_approval` | Tasks pending TL approval | Tasks where TL approval is still false. | pending tl approval, not tl approved, awaiting tl approval, tl approval pending |
| `pending_manager_approval` | Tasks pending manager approval | Tasks approved by TL but not yet approved by Manager. | pending manager approval, not manager approved, awaiting manager approval, manager approval pending |
| `reopened_tasks` | Reopened tasks | Tasks that have been reopened (reopenCount > 0) or were created from a reopen. | reopened projects, tasks with reopens, tasks created by reopen |
| `open_escalations` | Open escalations | Escalations stored on tasks with status Open. Date filter: when the escalation was raised. | open escalations, escalations open, escalations raised, escalation list, how many escalations |
| `resolved_escalations` | Resolved escalations | Escalations stored on tasks with status Resolved. Date filter: when the escalation was raised. | resolved escalations, closed escalations |
| `all_escalations` | All escalations | All escalations (Open and Resolved) stored on tasks. | all escalations, total escalations, escalations per scope, escalations by status |
| `people` | People | User accounts (active and inactive unless "active" is asked). Filter by role, designation, who they report to, or active. | people, users, employees, team members, developers |
| `qa_rounds` | QA dashboard rounds | QA dashboard rows: one per QA round linked to a domain (archived rounds of completed domains and Terminated domains without a verdict left out). A round counts as passed when its result is QA Pass (the current round passes when the domain is QA Pass, submitted or ReviewPending). Pass rate = passed / rounds. | qa pass rate, pass rate, qa rounds, qa performance, qa person |
| `qa_records` | QA records | Every stored QA record (one per review), by its QA outcome. For the QA dashboard numbers use QA dashboard rounds. | qa records, qa reviews, qa entries, qa records failed, qa outcome |
| `performance_report` | Performance report | One row per developer per domain (a shared domain counts for each developer). Completed = submitted; on time = submitted, never delayed, completed by target date; delayed = submitted and delayed or completed late; pending = not submitted and not Terminated. Date filter: the domain assign date. | performance report, developer performance, developer wise performance, performance of developers, team performance |
| `developer_summary` | Developer summary | One row per developer per domain. Submitted; delayed = submitted and delayed or completed late; R&D completed = submitted and an R&D task or moved to R&D; iterations = the domain was rejected back to that developer at least once. Date filter: the developer assign date. | developer summary, dev summary, developer work summary, iterations, rejections per developer |
| `kpi_submitted` | KPI submitted domains | Developer KPI inputs: submitted domains of R&D-department tasks, by KPI category: R&D (moved to R&D), POC (POC task) or Feasibility (any other). Date filter: the completion date. The KPI score itself is not computed here. | kpi, kpi count, kpi domains, feasibility count, poc count |
| `qa_errors` | QA errors | Individual QA errors logged on QA records (unwound from qadatas.qaErrors). | qa errors, qa defects, qa issues, errors by type, dev status of qa errors |
| `qa_doubts` | QA doubts | Individual QA doubts logged on QA records (unwound from qadatas.qaDoubts). | qa doubts, doubts raised by qa, pending qa doubts |
| `qa_time_logs` | QA time logs | QA review sessions logged on QA records (unwound from qadatas.timeLogs), with total hours. | qa time, qa hours, qa duration, time spent in qa, qa time logs |
| `pocs` | POCs | POC (Proof of Concept) documents created for tasks. | pocs, poc documents, proof of concept docs, poc forms, poc created |
| `annotations` | Annotations | Domain annotation documents storing search/PDP/review scopes and complexity. | annotations, domain annotations, scope annotations, annotated domains |
| `activity_logs` | Activity logs | Audit activity log entries recorded across tasks and domains. | activity logs, audit logs, recent activity, action history, who changed |
| `team_kpi_targets` | Team KPI targets | Monthly TL / ATL task targets (unwound from teamkpitargets.targets). | team kpi targets, tl kpi targets, atl targets, monthly kpi targets |
| `kpi_snapshots` | KPI snapshots | Monthly snapshots of eligible developers for KPI scoring. | kpi snapshots, eligible developers snapshot, monthly kpi snapshot |

### No dashboard pages: rules are filters

The bot knows nothing about dashboard screens. A question is **metric × filters × grouping × period**, and the
business rules some screens use are ordinary computed filters (`src/metrics/dimensions.ts`) that any question can combine:

| Filter | Rule |
| --- | --- |
| `rndWork` | R&D-type task, or status in-R&D, or moved to R&D at some point ("R&D domains") |
| `feasibility` | Feasible / Not feasible / Partially feasible (submitted domains only) |
| `qaReviewed` | has a current or an earlier QA round ("sent to QA", "went through QA") |
| `qaPersonAssigned` | the current QA round has a QA person ("assigned to QA") |

- A computed filter is calculated only when a question uses it (`Dimension.compute`, after the task join, before
  the metric's stages). "terminated R&D domains that went through QA" -> `terminated` + `rndWork` + `qaReviewed`.
- "in R&D" next to another status ("domains in rnd that are terminated") and "R&D" without the word department
  mean `rndWork = yes`; "R&D department" stays a department filter.
- QA statuses (`qa_pass`, `qa_fail`, … `submitted_for_qa`, `in_qa_now`) count a domain's status **right now** and
  add a second line (`Metric.companion`): the QA rounds with that result, as on the QA Dashboard, or the domains
  that ever went to QA.
- QA, TL, developer and manager are roles: "assigned to QA" becomes `qaPersonAssigned = yes`; any other role in a
  person filter goes back to the model to fix.
- A follow-up that names no subject of its own ("how many are terminated") keeps the previous computed filters.
- When no metric alias is in the question, metrics close in meaning (embeddings) are given to the model; when the
  form still fails, the bot asks which of the close metrics was meant instead of refusing.
- Role-based views (a Head's department, a Developer's own domains) are not mirrored: the bot counts like an Admin.
- `tests/rules.test.ts` runs each rule's pipeline, copied from the dashboard backend, and checks that the bot's
  per-status counts with the filter are identical. When the dashboard changes a rule, update both.

## Layout

```
src/
  main.ts  ask.ts  answer.ts  records.ts  refs.ts  config.ts  db.ts  llm.ts
  metrics/     types, dimensions (+ business rules), catalog, distinct, domains, tasks, reports (+ POCs, logs, KPI),
               build (pure), run
  understand/  examples (few-shot bank), read (step 1), match (step 2), understand (step 3: pick + agreement of several
               picks), verify (step 4), form, check, periods
  rag/         index.ts (allow-list, texts, embeddings, sync, store), search.ts
  server/      server.ts (HTTP + SSE server, sessions for follow-ups, the queue, chat logs)
public/        the chat page (plain JS, no build)
tests/         *.test.ts (npm test), answers.ts, forms.ts, golden.ts, cases/
```
