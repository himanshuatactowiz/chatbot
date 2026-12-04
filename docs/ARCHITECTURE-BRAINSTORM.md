# TMS Chatbot — Architecture Brief (for brainstorming)

> **How to use this file:** paste it into ChatGPT (or any assistant) as context, then ask questions from the
> "Brainstorming prompts" section at the end. Everything needed to reason about the design is in this file; no code
> access is required.

---

## 1. What we are building (the "what")

A **chatbot that answers questions about our internal Task Management System (TMS)**, using its live MongoDB
database. Users are managers, team leads (TLs), developers, QA and sales people who today read the numbers off the
TMS web dashboard.

Typical questions:

- "How many domains are on hold for developer X?"
- "Open domains of TL Y per status"
- "How many terminated domains are on the R&D Tasks page?"
- "QA pass rate per QA person last month"
- "Who has the least KPI submitted domains?"
- "What is the target date of OPS-101?" / "Is example.com feasible?"
- "What does project RD-655 need to scrape?" (free-text content, not a number)

### Domain vocabulary

| Term | Meaning |
| --- | --- |
| **Task / project** | One project, identified by a code like `RD-655` or `OPS-101`. Department R&D or Operations. |
| **Domain** | A website under a task. Developers work on domains; QA reviews them. Most dashboard cards count *domains*. |
| **Status** | ~21 domain statuses: pending, in-progress, delayed, submitted, in-R&D, On-Hold, Terminated, QA Pass/Fail, … |
| **Dashboard page** | Each TMS page (Task page, R&D Tasks page, Feasible page…) counts its *own subset* of domains, so the same status card shows different numbers on different pages. |
| **Business rules** | e.g. "currently in delay", "submitted on time", "reopened", "feasible" — each a precise rule defined in the dashboard's backend code. |

### Hard requirements

1. **Numbers must match the dashboard exactly.** If the bot says 219 and the dashboard says 224, users stop trusting it.
2. **Never guess.** A wrong number stated confidently is worse than "I can't answer that yet".
3. **Runs locally** on a small open model (Ollama, currently `qwen3:8b`, 8K context). Company data does not leave the machine.
4. **Read-only** against the production database.
5. **Transparent:** the user must be able to see how the bot interpreted the question.

---

## 2. Why the architecture looks like this (the "why") — the journey

The current design is the result of three attempts. Understanding what failed is the main reason for the choices.

### Attempt 1 — Classic RAG + analytics (Gemma 4 31B)
Embed all project records, retrieve the top-K, let the model answer.
- **Failed for counting.** Retrieval returns a *sample* of records; a model cannot count "how many domains are
  delayed" from 6 retrieved chunks. Numbers were wrong or invented.
- Kept: RAG is still good for *free-text* questions ("what is the scope of RD-655").

### Attempt 2 — Model writes MongoDB pipelines (LangGraph planner)
The model wrote 1–3 aggregation pipelines with macros; a validator enforced read-only stages, allow-listed
collections/fields/values, then an executor ran them. Added a glossary of business terms, few-shot examples, plan
checks, an auto-fixer, retries, token-budget handling.
- **Failed on correctness and maintainability:**
  - The model re-invented business rules each time ("overdue", "open", "on time") and got them subtly wrong.
  - Invented filters nobody asked for, people/projects not in the question, JSON truncation, retry loops.
  - Every fix was another prompt rule or validator patch → an ever-growing pile of special cases.
  - Even a *valid* pipeline could be *semantically* wrong, and nothing could prove it right.
- Lesson: **"let the LLM write the query" puts business logic in the least reliable component.**

### Attempt 3 (current) — Semantic layer: "the model fills a form, code computes the number"
Inspired by semantic layers / metric stores (dbt metrics, Cube, LookML):
- Every business number is a **metric defined once in code**, ported rule-by-rule from the dashboard backend
  (each metric records the dashboard file/function it was copied from).
- The model's only job is **language understanding**: map the question to a small JSON form.
- Code does everything deterministic: validation, name resolution, pipeline building, execution, answer text.

Result on the first measurement: `qwen3:8b` filled 79/113 forms right before clean-up; quote-based verification and
schema changes then fixed most of the remaining misses (see §5).

---

## 3. How it works (the "how")

### 3.1 Pipeline per question

```
question
  -> hints        (no model)  recognise project codes, websites, people, dates, enum values in the text
  -> shortlist    (no model)  match words against metric/page aliases -> "likely metrics" for the prompt
  -> understand   (1 model call) fill the JSON form, constrained by a JSON schema with enums
  -> verify       (no model)  every value must quote words from the question; drop unquoted values;
                              flag hints the form ignored
  -> check        (no model)  form vs catalog; resolve names -> user ids, codes -> task ids, words -> stored
                              values, period tokens -> date ranges
        └─ if wrong: ONE repair call to the model with the precise problem, then give up honestly
  -> route by intent
       metric       build pipeline (pure function) -> MongoDB -> answer from templates
       record       fixed "card" for a task / website / person / POC / annotation
       search       vector search over project records, model answers (labelled "not a verified count")
       clarify      ask back with 2–4 options ("there is no 'blocked' status — did you mean…")
       unsupported  "I can't answer that yet" + what it can answer; logged to data/unanswered.jsonl
```

Typically **1 model call per question** (2 with a repair). The model never sees or writes a query, and never writes
or rephrases a number.

### 3.2 The form (the contract between the model and the code)

```json
{
  "intent": "metric",
  "metric": "on_hold",            "metricQuote": "on hold",
  "page": "rnd",                  "pageQuote": "R&D tasks page",
  "filters": [{ "field": "developer", "value": "Developer X", "quote": "Developer X", "op": "eq" }],
  "groupBy": "status",            "groupByExtra": [], "groupByQuote": "per status",
  "timeBucket": "",               "aggregates": [], "having": [],
  "show": "count",                "sortBy": "", "limit": 0, "includeZero": false,
  "period": "last_month",         "from": "", "to": "", "periodQuote": "last month", "dateField": "",
  "records": [], "clarification": "", "options": []
}
```

Design decisions inside the form:
- **Enums from the catalog.** `metric`, `page`, filter `field`, `groupBy`, `dateField` are enums in the JSON schema
  passed to Ollama's structured output → the model *cannot* name a metric or field that doesn't exist.
- **Only `intent` is required.** When every field was required, the small model filled them "just in case"
  (invented periods, groupings, `"all"` as a value). Optional fields + defaults fixed that.
- **Evidence quotes.** Every filled value carries the exact words from the question that justify it. Code checks
  the quote really appears in the question (fuzzy, Dice similarity ≥ 0.85, tolerant of typos and filler words).
  No quote → value removed. One generic rule replaced dozens of regex clean-up rules.
- **Period tokens, not dates.** The model writes `last_month` / `last_7_days` / `2026-03`; code does the date
  arithmetic (small models are bad at it).
- **Composable:** filters with ops (eq/ne/gt/gte/lt/lte/exists/contains), two-level grouping, time buckets,
  aggregates (sum/avg/min/max), `having` thresholds, sort, top-N, list vs count.

### 3.3 The semantic layer (metric catalog)

- **Metric** = `{ id, label, collection, aliases, description, source, stages, defaultDate, measures?, rate?, unit }`.
  ~45 metrics over domains, tasks/escalations, people, QA rounds/records, performance reports, developer summary,
  KPI inputs, POCs, annotations, activity logs, KPI targets/snapshots.
- **Dimension** = a filter/group-by field per collection: `{ label, path, kind: user|task|enum|bool|number|date,
  values?, synonyms?, array? }`. Defined once; prompt, schema, checks and pipeline builder all read the same file.
  Adding a dimension makes it available to every metric of that collection.
- **Page** = a dashboard page's domain subset (Task, R&D Tasks, R&D Submitted, Feasible, Not Feasible, Partial
  Feasible). An answer is **page × metric × filters**: the page's stages run before the metric's. If no page is named,
  the bot gives the whole-system number plus the same count on every other page, so any number seen on the dashboard
  can be found in the answer.
- **Global rules** applied everywhere, like the dashboard: records of deleted tasks are excluded; "tasks" questions
  that count domains also report distinct tasks.

Pipeline shape (built by a pure, unit-tested function):
```
[live records] [join task if needed] [page stages] [metric stages] [filters] [period]
  then count -> one $group | group -> $group per value, sorted | list -> readable fields, capped
```

### 3.4 Answers

Every answer contains:
- **Understood:** metric · page · filters · period · grouping — so a misinterpretation is visible at once.
- **How this is counted:** the rule in plain words and the dashboard source it was copied from.
- Typed blocks (metric cards, tables, options) rendered by the web page; same content as markdown for CLI/logs.
- Numbers come only from code templates.

### 3.5 Supporting parts

| Part | What it does |
| --- | --- |
| `refs` | Cached reference data (people, project codes, websites, stored values, orphan records). Fuzzy-resolves what users type; ambiguous person → clarify question; unknown value → message with suggestions. |
| Sessions | In-memory, 2 h TTL. Keeps the last question + form so follow-ups ("and last month?", "list them", "how many are terminated") start from the previous form, page included. |
| Queue | One question at a time (a local model serves one request at a time). |
| RAG | Incremental index: records → text docs → `nomic-embed-text` embeddings in `data/index.json`; only changed docs re-embedded. Used only for the `search` intent. |
| Server | Plain `node:http`, Server-Sent Events (status, tokens, answer). Endpoints: `/api/chat`, `/api/health` (which DB + record counts, to detect "bot and dashboard read different copies"), `/api/capabilities`. |
| UI | Plain JS page, no build step. CLI REPL with `/form on` to show the filled form. |
| Safety | Read-only Mongo user + a command monitor that flags any non-read command; 20 s query timeout; row caps. |
| Logs | Every chat to its own log file (question, form, fixes, problems, pipelines, answer, timings); unanswered questions to `data/unanswered.jsonl` as a backlog. |
| Config | `config/model.json`, hot-reloaded each question (model, context size, token caps, retrieval K). Bigger model = one-line change. |

### 3.6 Stack

TypeScript (Node ≥ 20, ESM), `mongodb` driver, `zod`, Ollama over plain HTTP (`qwen3:8b` chat, `nomic-embed-text`
embeddings), temperature 0. No LangChain/LangGraph (removed in the rebuild — added complexity, little value once the
model only fills a form).

---

## 4. Testing strategy (how we know it's right)

The architecture splits "is the number right?" from "did the model understand?", so each is tested separately:

| Test | Needs | Proves |
| --- | --- | --- |
| `npm test` | MongoDB (pure parts without) | Pipeline shapes; every metric's count equals an independently written plain-MongoDB "truth"; every metric runs grouped by each of its fields; quote verification; each dashboard page's per-status counts equal the dashboard backend's own pipeline. |
| `test:answers` | MongoDB | Every test case answered from its **expected form** with no model → metrics, checks and answer text are right on their own. |
| `test:forms` | Ollama + MongoDB | Understanding accuracy: model's form vs expected form; tuned set and **held-out** set reported separately. |
| `test:golden` | Ollama + MongoDB | End-to-end answer vs expectation. |

Test cases come from QA sheets, dashboard cards, held-out questions and real mistakes found in live chat logs.
Workflow for a new failure: capture the wrong form as a fixture → fix generically → regression test.

Adding a question type = add a metric (id, aliases, description, source, stages) + its plain-Mongo truth test +
example cases.

---

## 5. Trade-offs we accepted

| We chose | We gave up | Why |
| --- | --- | --- |
| Fixed metric catalog | Open-ended ad-hoc questions | Correctness and auditability over coverage; unanswered questions are logged and become new metrics. |
| Small local model | Raw language ability | Privacy, cost, latency; the form makes the model's job small enough for 8B. |
| Rules ported by hand from dashboard code | Automatic sync | Exact parity; tests compare against the dashboard's own pipelines. Cost: when the dashboard changes, we must update both. |
| One repair call max | Higher recall on hard questions | Bounded latency; honest refusal beats a loop of guesses. |
| Admin view only | Role-based views (a Head sees their department, a developer sees their own domains) | Simpler; not yet mirrored. |
| In-memory sessions | Persistence across restarts | Simplicity. |
| Single-request queue | Concurrency | One local model; fine for a small team. |

---

## 6. Known gaps / open problems

- **Metric choice** is the remaining main source of understanding errors (e.g. "delayed" status vs "currently in
  delay" rule; "R&D" meaning status, page or department).
- **Coverage:** anything not in the catalog is refused (by design) — need a process to grow the catalog from
  `unanswered.jsonl`.
- **Dashboard drift:** rules are copied; if the dashboard backend changes, the bot silently diverges until tests catch it.
- **Role-based scoping** not implemented.
- **Follow-up detection** is heuristic (regex on "and…", "what about…", no subject word).
- **Scaling:** single queue, one model, in-memory sessions; no auth on the HTTP server.
- **RAG answers** are unverified and only labelled as such.
- **Explanations / "why" questions** (why did this number change?) are not supported in the current design.
- Minor: README still references an old `normalize.ts` step that was replaced by quote-based `verify.ts`.

---

## 7. Brainstorming prompts (ask ChatGPT these)

**Architecture**
1. Given this "LLM fills a form, code computes" design, what are its biggest structural weaknesses as the catalog
   grows from ~45 to 200+ metrics? How would the prompt and enum schema scale within an 8K context?
2. Should the metric catalog be generated from (or shared with) the dashboard backend instead of hand-ported? What
   would a single shared semantic layer look like (Cube, dbt Semantic Layer, custom)?
3. Compare this design with text-to-SQL/text-to-Mongo agents and with off-the-shelf semantic-layer + LLM products.
   When would we regret not having chosen them?
4. How should role-based access (department/own-domains views) be added without breaking parity tests?

**Understanding accuracy**
5. Better ways to pick the metric than alias shortlist + one model call: two-stage classification, embedding-based
   retrieval of metrics, few-shot selected by similarity, constrained decoding tricks, a small fine-tune?
6. Is "evidence quotes" a known technique? How else can we ground form values against the question?
7. How should ambiguity (e.g. "R&D" = status / page / department) be handled: rules, clarification, or confidence scores?
8. Better follow-up / conversation-state handling than "keep previous form and patch it"?

**Product & operations**
9. How to turn `unanswered.jsonl` + chat logs into a prioritised metric backlog automatically?
10. What should "explain this number" / drill-down / "why did it change since last week" look like on top of this
    architecture?
11. How to detect dashboard drift early (CI against the dashboard repo, snapshot comparisons, health checks)?
12. What is needed to move from a single-user local tool to a team service (auth, concurrency, model serving,
    persistence, observability)?
13. Which evaluation metrics should we track over time (form accuracy, answer accuracy, refusal rate, clarify rate,
    latency), and what targets are reasonable?
