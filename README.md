# TMS chatbot

Answers questions about the ACT Task Management System (tasks, domains, people, QA) from its MongoDB database, with
a local model (Ollama).

## How it works: the model fills a form, code computes the number

The model never writes a database query. Every business number is defined once, in code, as a **metric**
(`src/metrics/`), ported from the TMS dashboard's own backend rules. For each question the model only fills a small
form:

```json
{ "intent": "metric", "metric": "currently_delayed", "filters": [{"field": "developer", "value": "Ajay Chauhan"}],
  "period": "last_month", "groupBy": "", "show": "count" }
```

Code checks the form, resolves names, codes and values against the database, builds the pipeline and writes the
answer from a template. The metric, filter fields and group-by are enums in the JSON schema the model must follow,
so it cannot name a metric that does not exist. A question that fits no metric gets "I can't answer that yet" (and
is logged to `data/unanswered.jsonl`), never a guess.

```
question
  -> hints            project codes, websites, people, dates, enum values (no model) src/understand/hints.ts
  -> understand       one model call fills the form with evidence quotes              src/understand/understand.ts
  -> verify           drop values without a matching quote; flag unused hints (no model) src/understand/verify.ts
  -> check            form vs catalog; names/values resolved; one repair call if wrong  src/understand/check.ts
  -> route
       metric         build pipeline -> MongoDB -> template answer                     src/metrics/build.ts, run.ts
       record         fixed card for a task / website / person                         src/records.ts
       search         vector search over project records, model answers (labelled)     src/rag/
       clarify        a question back, with options
       unsupported    "I can't answer that yet" + what it can answer
```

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

## Adding a question type

1. Add a metric to `src/metrics/domains.ts`, `tasks.ts` or `reports.ts`: id, label, aliases, description, source,
   stages (and measures for report-style metrics).
2. Add its plain-MongoDB truth to `tests/metrics.test.ts`.
3. Add example questions with their expected form and answer to a file in `tests/cases/`.
4. Run the tests below, then `npx tsx scripts/metrics-table.ts` and paste the table into this README.

New filter or group-by fields go in `src/metrics/dimensions.ts`; they become available to every metric of that
collection.

## Tests

| Command | Needs | Checks |
| --- | --- | --- |
| `npm test` | MongoDB (pure parts run without) | quote-based form verification (`tests/verify.test.ts`), catalog integrity, form schema, shortlist, periods, pipeline shapes; every metric's count equals a separately written plain-MongoDB truth; every metric runs grouped by each of its fields |
| `npm run test:answers` | MongoDB | every case's expected form answered with no model, checked against its plain-MongoDB expectation (verifies metrics, checks and answers alone) |
| `npm run test:forms` | Ollama + MongoDB | understanding: the model's form for every case vs the expected form (tuned and held-out sets reported separately) |
| `npm run test:golden` | Ollama + MongoDB | end to end: the whole bot's answer vs the expectation (tuned and held-out sets reported separately) |

When `test:forms` shows a new kind of model mistake, copy the model's wrong form (the `raw` line) into a
`tests/fixtures/forms-<date>.json` file and add a clean-up rule in `src/understand/normalize.ts` until
`npm test` passes.

Cases live in `tests/cases/*.json` (QA sheets, dashboard cards, live-log mistakes, core questions). Each has the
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
| `qa_pass` | QA Pass | Domains whose status is exactly "QA Pass". | qa pass, qa passed, passed qa |
| `qa_fail` | QA Fail | Domains whose status is exactly "QA Fail". | qa fail, qa failed, failed qa |
| `qa_doubt` | QA Doubt | Domains whose status is exactly "QA Doubt". | qa doubt |
| `qa_running` | QA Running | Domains whose status is exactly "QA Running". | qa running, in qa |
| `qa_pending` | QA Pending | Domains whose status is exactly "QA Pending". | qa pending, waiting for qa |
| `qa_reject` | QA Reject | Domains whose status is exactly "QA Reject". | qa reject, qa rejected |
| `currently_delayed` | Currently in delay | Domains in an active status (delayed, in-progress, Under-Development, Submitted For QA, ReviewPending or a QA status) AND (status delayed OR delayed at least once OR target date passed). | currently in delay, currently delayed, overdue, running late, behind schedule |
| `submitted_delayed` | Submitted delayed | Submitted domains with a developer that were delayed at some point OR completed after their target date. | submitted delayed, submitted late, delivered late, completed late, submit late |
| `submitted_on_time` | Submitted on time | Submitted domains never delayed (delayedCount 0) and completed on or before their target date (or with no target date). | on time, on-time, submitted on time, delivered on time, completed on time |
| `completed_after_target` | Completed after target date | Domains (any status) whose completion date is later than their target date. | completed after target date, completed after their target date, finished after deadline, missed target date |
| `reopened` | Reopened | Reopened domains not yet submitted: reopened (status Reopened, a reopened copy, earlier submissions kept, or its task created by a reopen) and status Reopened, YetToAssign, pending, in-progress, Under-Development or delayed. | reopened, reopened tasks, reopened domains, reopen |
| `ever_reopened` | Ever reopened | Domains that were reopened at some point, whatever their status now. | ever reopened, reopened at any time, reopened before, reopen history, were reopened |
| `escalated` | Escalated | Domains covered by an Open escalation on their task. | escalated, escalated tasks, escalated domains, escalations apply, have open escalations |
| `feasible` | Feasible (submitted) | Submitted domains whose submission says feasible (also the Sales Outcomes page scope; filter or group by sales outcome for its cards). | feasible, feasible domains, feasible tasks, submitted feasible, sales outcomes |
| `not_feasible` | Not feasible | Submitted domains whose submission says not feasible and that are not partially feasible. | not feasible, infeasible, not possible, feasible no |
| `partially_feasible` | Partially feasible | Submitted domains not fully feasible but marked partially feasible. | partially feasible, partial feasible, partly feasible |
| `no_sales_outcome` | No sales outcome yet | Feasible submitted domains whose sales outcome is not set. | no sales outcome, without sales outcome, no outcome yet, sales outcome pending, outcome not set |
| `project_posted` | Project posted | Submitted, feasible domains posted to the client (set when the sales outcome is "Project on board"). | project posted, projects posted, posted to client, project on board, on board |
| `tasks` | Tasks (projects) | Task records (one per project code), R&D and Operations. Date filter: the task assign date (the task page filter) unless another date is named. | total tasks, total task, all tasks, projects, project codes |
| `tasks_completed` | Completed tasks | Tasks with a completion date. | completed tasks, tasks completed, finished tasks, tasks with completion date |
| `tasks_not_completed` | Tasks not completed | Tasks without a completion date. | tasks not completed, not completed yet, incomplete tasks, tasks without completion date |
| `open_escalations` | Open escalations | Escalations stored on tasks with status Open (the Escalations page). Date filter: when the escalation was raised. | open escalations, escalations open, escalations raised, escalation list, how many escalations |
| `resolved_escalations` | Resolved escalations | Escalations stored on tasks with status Resolved. Date filter: when the escalation was raised. | resolved escalations, closed escalations |
| `people` | People | User accounts (active and inactive unless "active" is asked). Filter by role, designation, who they report to, or active. | people, users, employees, team members, developers |
| `qa_rounds` | QA dashboard rounds | QA dashboard rows: one per QA round linked to a domain (archived rounds of completed domains and Terminated domains without a verdict left out). A round counts as passed when its result is QA Pass (the current round passes when the domain is QA Pass, submitted or ReviewPending). Pass rate = passed / rounds. | qa pass rate, pass rate, qa rounds, qa performance, qa person |
| `qa_records` | QA records | Every stored QA record (one per review), by its QA outcome. For the QA dashboard numbers use QA dashboard rounds. | qa records, qa reviews, qa entries, qa records failed, qa outcome |
| `performance_report` | Performance report | One row per developer per domain (a shared domain counts for each developer). Completed = submitted; on time = submitted, never delayed, completed by target date; delayed = submitted and delayed or completed late; pending = not submitted and not Terminated. Date filter: the domain assign date. | performance report, developer performance, developer wise performance, performance of developers, team performance |
| `developer_summary` | Developer summary | One row per developer per domain. Submitted; delayed = submitted and delayed or completed late; R&D completed = submitted and an R&D task or moved to R&D; iterations = the domain was rejected back to that developer at least once. Date filter: the developer assign date. | developer summary, dev summary, developer work summary, iterations, rejections per developer |
| `kpi_submitted` | KPI submitted domains | Developer KPI inputs: submitted domains of R&D-department tasks, by KPI category: R&D (moved to R&D), POC (POC task) or Feasibility (any other). Date filter: the completion date. The KPI score itself is only on the KPI page. | kpi, kpi count, kpi domains, feasibility count, poc count |

### Dashboard pages

Each dashboard page counts its own set of domains, so a status card shows a different number on each page
(Terminated: 224 on the Task page, 13 on the R&D Tasks page). The form has a `page` next to the `metric`:
an answer is **page × metric × filters**, and the page's rule runs before the metric's (`src/metrics/pages.ts`).

| Page | Its domains |
| --- | --- |
| `task` | every domain (Task page, Admin view): the default when no page is named |
| `rnd` | R&D-type task, or status in-R&D, or moved to R&D at some point |
| `rnd_submitted` | submitted, and R&D-type task or moved to R&D |
| `feasible` / `not_feasible` / `partial_feasible` | submitted, by feasibility |

- A question that names no page gets the whole-system number plus a line with the same count on every other page.
- "in R&D" next to another status ("domains in rnd that are terminated") and "R&D" without the word department
  mean the R&D Tasks page; "R&D department" stays a department filter.
- A follow-up that names no subject of its own ("how many are terminated") keeps the previous page.
- Role-based views (a Head's department, a Developer's own domains) are not mirrored: the bot counts like an Admin.
- `tests/pages.test.ts` runs each page's pipeline, copied from the dashboard backend, and checks that the bot's
  per-status counts are identical. When the dashboard changes a page, update both that pipeline and `pages.ts`.

## Layout

```
src/
  main.ts  ask.ts  answer.ts  records.ts  refs.ts  repl.ts  config.ts  db.ts  llm.ts
  metrics/     types, dimensions, catalog, pages, domains, tasks, reports, build (pure), run
  understand/  form (schema), hints, shortlist, understand (prompt + model call), check, periods
  rag/         document-search index (build, sync, search)
  server/      HTTP + SSE server, sessions (follow-ups keep the last form), chat logs
public/        the chat page (plain JS, no build)
tests/         *.test.ts (npm test), answers.ts, forms.ts, golden.ts, cases/
```
