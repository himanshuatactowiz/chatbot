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
| **Dashboard page** | Each TMS page (Task page, R&D Tasks page, Feasible page…) counts its *own subset* of domains. The bot has no pages: a page's subset is a business rule used as an ordinary filter ("R&D work: yes"). |
| **Business rules** | e.g. "currently in delay", "submitted on time", "reopened", "feasible" — each a precise rule defined in the dashboard's backend code. |

### Hard requirements

1. **Numbers must match the dashboard exactly.** If the bot says 219 and the dashboard says 224, users stop trusting it.
2. **Never guess.** A wrong number stated confidently is worse than "I can't answer that yet".
3. **Runs locally** on a small open model (Ollama: `qwen3:8b` by default, `gemma3:12b` in the latest measurements; 8K context). Company data does not leave the machine.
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

The understanding step itself was rebuilt twice inside this design. First the model filled the whole form in one
call, checked by "evidence quotes"; then it was split into **read → match → pick**, so the model never sees the whole
catalog and can only choose among candidates code found by meaning. The latest measurement is in §6.

---

## 3. How it works (the "how")

### 3.1 Pipeline per question

```
question
  -> examples   (no model)   the most similar questions already answered and checked by a person (embeddings over the
                             tuned test cases + config/examples.json), shown to the model as hints
  -> read       (model call) what the user wants, in plain words, without the catalog: count / list / breakdown, what is
                             counted, each condition (clean phrase + the user's own words), names, period, breakdown,
                             ranking, follow-up
  -> tidy       (no model)   what the reading put in the wrong place goes where it belongs: a person's name, a project
                             code, a "per X" breakdown, two dates (people and codes from the database, field labels
                             from the catalog; no word lists)
  -> match      (no model)   for each condition / name / breakdown: the closest catalog entries (metrics, stored values,
                             fields, date fields), by embedding similarity of both phrasings + a little BM25 word
                             overlap; only entries of metrics that count what the question counts
  -> pick       (model call) for every numbered item, one of ITS OWN candidates or "none"; then the metric. The JSON
                             schema is built per question, so nothing else can be chosen. Each metric is shown with its
                             rule and how it differs from look-alikes. Optionally several picks; disagreement -> ask
  -> verify     (no model)   decisions -> form, checked by structure: "none" -> ask; two metrics -> one becomes a filter
                             if one is nearly as close, else ask; no metric named -> the base metric of what is counted;
                             count/list, grouping, ranking and period copied from the reading
  -> check      (no model)   form vs catalog; resolve names -> user ids, codes -> task ids, words -> stored values,
                             period tokens -> date ranges; ambiguous / unknown -> ask
  -> route by intent
       metric       build pipeline (pure function) -> MongoDB -> answer from templates
       record       fixed "card" for a task / website / person / POC / annotation
       search       vector search over project records, model answers (labelled "not a verified count")
       clarify      ask back with options ("I'm not sure what you mean by 'stuck'. Which of these?")
       unsupported  "I can't answer that yet" + what it can answer; logged to data/unanswered.jsonl
```

**2 model calls per question** (read + pick; more only with `pickSamples` > 1). No repair call: a form that fails the
checks is asked about instead. The model never sees or writes a query, and never writes or rephrases a number.

### 3.2 The form (the contract between the model and the code)

```json
{
  "intent": "metric",
  "metric": "terminated",
  "filters": [{ "field": "rndWork", "value": "yes", "op": "eq" }, { "field": "developer", "value": "Developer X", "op": "eq" }],
  "groupBy": "status",            "groupByExtra": [],
  "timeBucket": "",               "aggregates": [], "having": [],
  "show": "count",                "sortBy": "", "limit": 0, "includeZero": false,
  "period": "last_month",         "from": "", "to": "", "dateField": "",
  "records": [], "clarification": "", "options": []
}
```

Design decisions:
- **The model never fills the form directly.** It writes a plain-words reading, then ticks one candidate per item;
  code builds the form. Every filter traces back to something the user said (an item), so the model cannot add a
  filter nobody asked for, and every item must be decided, so it cannot drop one silently.
- **Candidates by meaning, not word lists.** The catalog's labels, aliases and descriptions are embedded once; each
  condition is compared with them. Word lists only ever grew.
- **Structural checks, not word rules.** verify.ts checks the decisions against the catalog's structure (does the
  metric have this field? did two items pick two metrics?), never against the question's words.
- **Period tokens, not dates.** The model writes `last_month` / `last_7_days` / `2026-03`; code does the date
  arithmetic (small models are bad at it).
- **Composable:** filters with ops (eq/ne/gt/gte/lt/lte/exists/contains), two-level grouping, time buckets,
  aggregates (sum/avg/min/max), `having` thresholds, sort, top-N, list vs count.

### 3.3 The semantic layer (metric catalog)

- **Metric** = `{ id, label, collection, aliases, description, source, stages, defaultDate, unit, measures?, rate?,
  companion?, base?, distinct? }`. ~65 metrics over domains, tasks/escalations, people, QA rounds/records, performance
  reports, developer summary, KPI inputs, POCs, annotations, activity logs, KPI targets/snapshots.
  - `base`: the one metric per unit that counts every row with no rule (All domains, Tasks, People…), used when the
    question names no rule of its own.
  - `distinct` (`src/metrics/distinct.ts`): how a metric differs from its look-alikes ("QA Reject is QA's verdict; the
    status Rejected is Rejected"), shown to the model when it picks, never embedded.
- **Dimension** = a filter/group-by field per collection: `{ label, path, kind: user|task|enum|bool|number|date,
  values?, synonyms?, array? }`. Defined once; prompt, schema, checks and pipeline builder all read the same file.
  Adding a dimension makes it available to every metric of that collection.
- **Business rules as filters.** What a dashboard page selects (R&D work, feasibility, went through QA, assigned to
  a QA person) is a *computed filter* any question can combine with any metric ("terminated R&D domains that went
  through QA"), checked against the dashboard's own pipelines in `tests/rules.test.ts`.
- **Global rules** applied everywhere, like the dashboard: records of deleted tasks are excluded; "tasks" questions
  that count domains also report distinct tasks.

Pipeline shape (built by a pure, unit-tested function):
```
[live records] [join task if needed] [computed filters used] [metric stages] [filters] [period]
  then count -> one $group | group -> $group per value, sorted | list -> readable fields, capped
```

### 3.4 Answers

Every answer contains:
- **Understood:** metric · filters · period · grouping — so a misinterpretation is visible at once.
- **How this is counted:** the rule in plain words and the dashboard source it was copied from.
- Typed blocks (metric cards, tables, options) rendered by the web page; same content as markdown for CLI/logs.
- Numbers come only from code templates.

### 3.5 Supporting parts

| Part | What it does |
| --- | --- |
| `refs` | Cached reference data (people, project codes, websites, stored values, orphan records). Fuzzy-resolves what users type; ambiguous person → clarify question; unknown value → message with suggestions. |
| Sessions | In-memory, 2 h TTL. Keeps the last question + form so follow-ups start from it. The model's reading says whether a question changes the previous one ("and last month?", "how many are terminated") or lists its answer ("list them"). |
| Queue | One question at a time (a local model serves one request at a time). |
| RAG | Incremental index: records → text docs → `nomic-embed-text` embeddings in `data/index.json`; only changed docs re-embedded. Used only for the `search` intent. |
| Server | Plain `node:http`, Server-Sent Events (status, tokens, answer). Endpoints: `/api/chat`, `/api/health` (which DB + record counts, to detect "bot and dashboard read different copies"), `/api/capabilities`. |
| UI | Plain JS page, no build step. CLI REPL with `/form on` to show the filled form. |
| Safety | Read-only Mongo user + a command monitor that flags any non-read command; 20 s query timeout; row caps. |
| Logs | Every chat to its own log file (question, form, fixes, problems, pipelines, answer, timings); unanswered questions to `data/unanswered.jsonl` as a backlog. |
| Config | `config/model.json`, hot-reloaded each question: models (also a different model per step), token caps, and the understanding knobs (examples, BM25 weight, thresholds, number of picks). Bigger model = one-line change. |

### 3.6 Stack

TypeScript (Node ≥ 20, ESM), `mongodb` driver, `zod`, Ollama over plain HTTP (`qwen3:8b` or `gemma3:12b` chat,
`nomic-embed-text` embeddings), temperature 0. No LangChain/LangGraph (removed in the rebuild — added complexity, little value once the
model only fills a form).

---

## 4. Testing strategy (how we know it's right)

The architecture splits "is the number right?" from "did the model understand?", so each is tested separately:

| Test | Needs | Proves |
| --- | --- | --- |
| `npm test` | MongoDB (pure parts without) | Pipeline shapes; every metric's count equals an independently written plain-MongoDB "truth"; every metric runs grouped by each of its fields; each business rule's per-status counts equal the dashboard backend's own pipeline; the understanding machinery (matching, tidying, base metric, two-metric resolution, agreement, example bank) with no model. |
| `test:answers` | MongoDB | Every test case answered from its **expected form** with no model → metrics, checks and answer text are right on their own. |
| `test:forms` | Ollama + MongoDB | Understanding accuracy: model's form vs expected form, per bucket (tuned / paraphrase / held-out), with 95% intervals. Every miss is tagged with the step it came from (`read`, `retrieval`, `pick`, `verify`), plus "metric offered" (read + match) and "picked when offered" (pick). **Silent wrong** (a wrong number stated confidently) is the headline. |
| `test:golden` | Ollama + MongoDB | End-to-end answer vs expectation. |

`scripts/compare-forms.ts` compares two `test:forms` reports case by case (fixed / broke), because totals hide trades.

Test cases come from QA sheets, dashboard cards, paraphrases and real mistakes found in live chat logs. The tuned
cases are also the example bank; a case is never shown itself (leave-one-out), and paraphrase / held-out cases are
never examples. Workflow for a new failure: find the step in the report → fix generically (or add the question as an
example) → regression test.

Adding a question type = add a metric (id, aliases, description, source, stages) + its plain-Mongo truth test +
example cases.

---

## 5. Trade-offs we accepted

| We chose | We gave up | Why |
| --- | --- | --- |
| Fixed metric catalog | Open-ended ad-hoc questions | Correctness and auditability over coverage; unanswered questions are logged and become new metrics. |
| Small local model | Raw language ability | Privacy, cost, latency; the form makes the model's job small enough for 8B. |
| Rules ported by hand from dashboard code | Automatic sync | Exact parity; tests compare against the dashboard's own pipelines. Cost: when the dashboard changes, we must update both. |
| No repair call; ask the user instead | Some questions a second try would get right | Measured: a repair call fixed 3 forms and broke 5. Asking is honest and bounded. |
| Two model calls (read + pick) | Latency (~6–8 s per question on a Mac with `gemma3:12b`) | Splitting "what does the user mean" from "which catalog entry" lets a small model choose from a short, per-question list. |
| Embeddings + structural checks | Hand-written word rules | Rules only grew; meaning and structure generalise to new wording and Hinglish. |
| Admin view only | Role-based views (a Head sees their department, a developer sees their own domains) | Simpler; not yet mirrored. |
| In-memory sessions | Persistence across restarts | Simplicity. |
| Single-request queue | Concurrency | One local model; fine for a small team. |

---

## 6. Known gaps / open problems

Latest measurement (2026-12-09, `gemma3:12b` + `nomic-embed-text`, 189 cases): tuned 89/129 forms exact (95 same
answer), paraphrase 41/60 (44 same answer); **silent wrong 23/129 tuned, 10/60 paraphrase**. Misses by step: pick 32,
retrieval 16, read 9. Fixes for the main patterns found there (names and breakdowns read as conditions, two metrics
chosen, a base metric chosen for a condition) are in the code and await the next measurement.

- **Pick** is the largest source of misses: the model chooses a look-alike ("unresolved" → resolved escalations,
  "lost projects" → submitted delayed). Levers: look-alike notes, examples, several picks, a bigger pick model.
- **Silent wrong** is still too high for a numbers bot; target well under 10%.
- **No truly held-out set**: the paraphrase set reuses the meanings of the tuned questions, so it flatters a little.
- **Coverage:** anything not in the catalog is refused (by design) — need a process to grow the catalog from
  `unanswered.jsonl`.
- **Dashboard drift:** rules are copied; if the dashboard backend changes, the bot silently diverges until tests catch it.
- **Role-based scoping** not implemented.
- **Scaling:** single queue, one model, in-memory sessions; no auth on the HTTP server.
- **RAG answers** are unverified and only labelled as such.
- **Explanations / "why" questions** (why did this number change?) are not supported in the current design.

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
5. We already use read → embedding match → constrained pick, with few-shot examples chosen by similarity. What
   would most improve the pick between look-alike metrics: a cross-encoder reranker, several picks with voting, a
   bigger model only for the pick, a small fine-tune once we have ~500 reviewed examples?
6. How else can we ground each form value in what the user said, beyond "every filter comes from a numbered item"?
7. How should ambiguity (e.g. "R&D" = status / R&D work / department) be handled: clarification, confidence from
   agreement of several picks, or score margins?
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
