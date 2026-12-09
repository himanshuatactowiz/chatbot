# Code guide: every file in `src/`, in plain language

This guide explains what each file does, how it does it, which other files it talks to, and when you would change it.
No prior knowledge of the code is assumed. Technical words are explained the first time they appear.

---

## 1. The idea in one picture

The bot works like a **bank counter**:

- **The customer** (the user) asks in their own words: *"how many websites has Rahul finished late last month?"*
- **The clerk** (the AI model, running in Ollama) works out what the customer means and **fills in a request slip**
  (we call it the **form**): *count · "Submitted delayed" · developer = Rahul · last month*.
- **The back office** (our code) takes the slip, looks up the real records in the database (MongoDB) and counts them
  with rules copied exactly from the TMS dashboard.

The AI **never counts and never writes database queries**. It only fills in the slip, choosing from options the code
gives it. All numbers come from code.

---

## 2. The journey of one question, and the file for each step

```
 user types a question
        │
        ▼
 server/server.ts ──── (or the terminal chat in main.ts)
        │
        ▼
 ask.ts  ◄── the conductor: runs every step below in order
        │
        ├─ 0. understand/examples.ts   find similar questions answered before (hints for the AI)
        ├─ 1. understand/read.ts       AI: "what does the user want?" (count/list, what, conditions, names, when)
        ├─    (in read.ts) tidyReading: move names, codes, "per X" and dates the AI put in the wrong place
        ├─ 2. understand/match.ts      code: find menu items close to each part (by meaning + shared words)
        ├─ 3. understand/understand.ts AI: tick one option per part, from the short lists only
        ├─    (optional, in understand.ts) ask the AI several times; if it disagrees, ask the user
        ├─ 4. understand/verify.ts     code: turn ticks into the form, check it makes sense
        ├─ 5. understand/check.ts      code: turn names into real people/projects/values from the database
        │
        ├─ 6. metrics/build.ts         code: build the database query from the form
        ├─    metrics/run.ts           code: run it on MongoDB, turn ids into names
        └─ 7. answer.ts                code: write the answer from a fixed template
        │
        ▼
 the answer goes back to the chat page
```

Other routes the conductor can take instead of 2 to 6:

| Question kind | Route | Files |
| --- | --- | --- |
| "details of RD-655", "who works on bershka.com" | show a **details card** | `records.ts` |
| "what does the RD-655 scope say" | **search the project texts** | `rag/search.ts` |
| "and for Ajay?" / "list them" | **follow-up** on the previous question | `ask.ts`, `verify.ts`, `server/server.ts` (sessions) |
| unclear / not on the menu | **ask the user back** | `ask.ts`, `answer.ts` |

---

## 3. Top-level files in `src/`

### `main.ts`: the start button
**What:** the file that runs when you type `npm start`, `npm run cli` or `npm run reindex`. It also holds the
**terminal chat** (`npm run cli`).
**How:**
1. checks that Ollama (the AI program) is running and the models are installed (`llm.ts`);
2. connects to MongoDB and prints which database it reads and how many records it has (`db.ts`);
3. updates the search index of project texts (`rag/index.ts`);
4. starts the web chat (`server/server.ts`), or, with `--cli`, the terminal chat (`runRepl()` at the bottom of
   this file): the same flow as the web page; typing `/form on` shows the form the AI filled, handy for debugging.

**Connected to:** `config.ts`, `db.ts`, `llm.ts`, `refs.ts`, `rag/index.ts`, `server/server.ts`, `ask.ts`.
**You change it:** almost never.

### `config.ts`: the settings reader
**What:** reads `config/model.json` (which AI models to use, and the tuning knobs) and checks every value is valid.
**How:** each setting has a type and a default (for example `examplesK` = 4). The file is **read again on every
question**, so a change in `model.json` applies without restarting.
**Connected to:** used by almost every file that talks to the AI.
**You change it:** only to add a new setting. To change a value, edit `config/model.json` instead.

### `db.ts`: the database connection
**What:** opens **one** connection to MongoDB for the whole app.
**How:** reads `MONGO_URI` and `MONGO_DB` from `.env`. It also watches every command sent to the database and shouts
if anything other than reading (find, count, aggregate) is attempted, as a safety net on top of a read-only user.
`dbInfo()` gives the host, database name and record counts shown at startup and in `/api/health`.
**Connected to:** `main.ts`, the tests.
**You change it:** almost never.

### `llm.ts`: talking to the AI (Ollama)
**What:** every conversation with the AI goes through here.
**How:** three kinds of calls to Ollama over HTTP:
- `chatJson()`: asks the AI for an answer that **must** follow a given shape (a JSON schema, a description of which
  fields and which allowed values). Used by read and pick. Each call can set its own model, temperature (randomness:
  0 = always the same answer) and "thinking".
- `chatStream()`: free text, word by word (used only by document search).
- `embed()`: turns texts into **embeddings**, lists of numbers where texts with similar meaning get similar
  numbers. This is how the bot finds "finished late" close to "Submitted delayed" without any word list. It retries
  once if Ollama hiccups.

It also has `checkOllama()` (are the models installed?), `modelInfo()` (exact model version, for test reports) and
`warmUp()` (loads the models so the first question isn't slow).
**Connected to:** `read.ts`, `understand.ts`, `match.ts`, `examples.ts`, `rag/*`, `main.ts`.
**You change it:** rarely; only for a new kind of call.

### `ask.ts`: the conductor
**What:** the heart of the bot. It runs one question from start to finish.
**How:** two main functions:
- `understandQuestion()`: question → checked form. Steps 0 to 5 from the picture: finds examples, asks the AI to
  read, matches, asks the AI to pick (once or several times), builds and checks the form. On every problem it chooses
  to **ask the user** instead of guessing, and logs the question to `data/unanswered.jsonl`.
- `ask()`: calls `understandQuestion()`, then runs the form (`metrics/run.ts`) or the details card (`records.ts`) or
  the text search (`rag/search.ts`), and makes the answer (`answer.ts`).

Also here: the **companion count** (a second line under QA answers, such as "QA rounds with result QA Pass"),
`answerForm()` (answers a ready-made form with no AI, used by tests), and `capabilities()` (the list of what the bot
can answer).
**Connected to:** nearly everything. The server, the terminal chat and the tests all call it.
**You change it:** when the order of the steps or the "when to ask the user" rules change.

### `answer.ts`: writing the answer
**What:** turns results into the message the user sees.
**How:** builds **blocks** (text, a table, a list, option buttons, a details card) for the web page, plus the same
content as plain text (markdown) for the terminal, logs and tests. Every answer shows:
- the number(s);
- **Understood:** what the bot thought you asked (metric, filters, period, grouping), from `understoodLine()`;
- **How this is counted:** the rule and the dashboard file it comes from.

`clarifyAnswer()` makes the "Which of these do you mean?" replies with buttons. **No AI writes or rewords a number.**
**Connected to:** `ask.ts`, `records.ts` (cards), `metrics/run.ts` (results).
**You change it:** to change how answers look.

### `records.ts`: details cards
**What:** for questions about **one named thing** (a task code like RD-655, a website, a person, a POC, an
annotation), shows a card with all its readable fields: dates, people, frequency, status…
**How:** finds the record (with `refs.ts`), reads its fields, turns ids into names, and returns a `Card`. Any
"what is the X of Y" question is answered from the same card.
**Connected to:** `ask.ts`, `refs.ts`, `answer.ts`.
**You change it:** to show more or fewer fields on a card.

### `refs.ts`: the address book
**What:** turns what the user typed into real database things, and database ids back into names.
**How:** keeps a cached copy (refreshed every few minutes) of people, project codes, websites and stored values.
- `findPeople()` / `onePerson()`: "Ajay" → the user Ajay Chauhan. If two people match, it raises a
  **ClarifyError** so the bot asks "which Ajay?".
- `taskId()`: "RD-655" → that task's id.
- `findSites()` / `siteKey()`: a website address → the stored domain (ignores `https://`, `www.`, trailing `/`).
- `resolveValue()`: "ecommerce" → the stored value "E-Commerce" (tolerant of typos via `similarity()`). An unknown
  value raises **UnknownValueError** with the closest real values as options.
- `liveClause()`: leaves out records of **deleted tasks**, as the dashboard does.
- `label()`: an id in a result → a readable name or code.
- `findHints()` (bottom of the file): finds project codes (RD-655) and website addresses written in the question that
  exist in the database, so a details question still finds its record when the AI's reading missed it.

**Connected to:** `check.ts`, `records.ts`, `metrics/run.ts`, `ask.ts`, `main.ts`.
**You change it:** rarely.

---

## 4. `src/understand/`: understanding the question (steps 0 to 5)

### `form.ts`: the request slip
**What:** defines the **form**, the contract between the AI side and the code side.
**How:** lists every field of the slip: `intent` (metric / record / search / clarify / unsupported), `metric`,
`filters` (field, value, operator such as equals / not / more than), `groupBy`, `timeBucket` (per day/week/month),
`period` / `from` / `to`, `dateField`, `show` (count or list), `sortBy`, `limit`, `records`, and more.
`compactForm()` prints only the filled fields (for logs and prompts).
**Connected to:** everything in understanding, `ask.ts`, the tests.
**You change it:** only to add a whole new kind of thing a question can ask for.

### `examples.ts`: similar questions answered before (step 0)
**What:** finds the questions most like the user's among those already **checked by a person**, and shows them to
the AI as hints ("a question like this was counted this way").
**How:**
- `loadExamples()` reads the bank: the **tuned** cases of `tests/cases.json` that have a correct form, plus
  `config/examples.json` (questions you add from real chats). Held-out and paraphrase test cases are **never** used,
  so they keep measuring honestly.
- `ExampleBank.similar()` embeds the user's question and the bank's questions, and returns the closest few (at most
  `examplesK`, only if similarity ≥ `exampleMinScore`).
- `describeForm()` writes a form as one readable line; `examplesBlock()` turns the examples into prompt text.

**Connected to:** `ask.ts` (finds them), `read.ts` and `understand.ts` (show them), `tests/forms.ts` (leaves the
case under test out).
**You change it:** never for new knowledge: **add examples to `config/examples.json` instead.**

### `read.ts`: step 1, the AI reads the question
**What:** the AI writes down what the user wants **in plain words**, without seeing the menu. This keeps it from
guessing menu ids.
**How:** a prompt explains the TMS (tasks, domains, statuses, roles) and the fields to fill, with fixed examples plus
the similar questions from step 0. The AI must answer in this shape (the **reading**):
- `kind`: data / details / search / other
- `action`: count / list / breakdown
- `things`: what is counted (domains, tasks, people…)
- `conditions`: each rule on the things, as a clean phrase (`meaning`) **and the user's own words** (`said`)
- `names`: people, project codes, websites written in the question
- `time`: period, from/to, which date, per day/week/month
- `breakdownBy`, `ranking` (most/least, top N), `measure` (average of…), `perGroup` (more than N per group)
- `followUp`: new / changes the previous question / lists the previous answer

**Tidying the reading (`tidyReading()`, bottom of the file).** Small AI models sometimes put things in the wrong
place. Right after the read, code moves them, using only the database and the catalog's own words, never word lists:
- a condition that is really a **person** ("tl Vaibhav Kot", or "developer" where the user typed "Ajay") becomes a
  name; a person is a word of someone's real name that is not a word the catalog uses;
- a condition that is really a **project code** that exists ("OPS-275") becomes a project;
- in a breakdown question, a condition that only names a **field** ("status", "per department", "QA person")
  becomes the breakdown;
- two exact **dates** in the question become the period when the AI left the period empty.

Every move is written to the log as a "fix", so you can see it happened.

**Connected to:** `llm.ts`, `examples.ts`, `periods.ts`, `match.ts` (word splitting), `metrics/dimensions.ts` and
`metrics/catalog.ts` (the catalog's words); `ask.ts` gives it the people list and the codes in the question.
**You change it:** only when many questions are misread in the same way and examples didn't fix it.

### `match.ts`: step 2, code finds the candidates
**What:** for every part of the reading, finds the closest **menu entries**: metrics, stored values ("Status: QA
Running"), fields ("Developer") and date fields ("created").
**How:**
- `buildEntries()` makes one text per menu entry from the catalog (label, aliases, description, synonyms).
- `Matcher.match()` compares each condition with every entry in two ways and adds them up:
  1. **by meaning** (embeddings): both the clean phrase and the user's own words are tried; the closer wins;
  2. **by shared words** (`Lexical`, a classic search-engine score called **BM25**: rare words shared with the
     entry count more), with a small weight (`lexicalWeight`).
- **What is counted**: compares the reading's `things` with each metric's unit, so a question about tasks isn't
  offered metrics that count POCs (`relevance()`).
- `conditionCandidates()` keeps the top 5 per condition plus close metrics; `personCandidates()` the person fields.
- `baseFor()` finds the **base metric** (counts every row, e.g. "All domains") of what the question counts.
- `unmatched()` lists conditions nothing came close to, so the bot asks instead of guessing.

**Connected to:** `llm.ts` (embeddings), `metrics/catalog.ts`, `metrics/dimensions.ts`; used by `ask.ts`,
`understand.ts`, `verify.ts`.
**You change it:** rarely. To make the bot find a metric, improve that metric's label, aliases or description instead.

### `understand.ts`: step 3, the AI ticks the boxes (the "pick")
**What:** the AI chooses, **for every numbered item** (each condition and name), one option from that item's own
short list, or "none". Then it chooses the metric.
**How:**
- `pickUserPrompt()` shows the similar questions, the question, the possible metrics, and each item with its options.
  Each metric option shows **its rule and how it differs from look-alikes** (from `metrics/distinct.ts`). The base
  metric is marked BASE.
- `pickJsonSchema()` builds the answer shape **for this question only**: each item's allowed answers are exactly its
  options plus "none". The AI physically cannot invent a field or skip an item.
- `pick()` makes one call; `pickMany()` makes several (the first fixed, the rest slightly random) when
  `pickSamples` > 1.
- Option keys look like `metric:on_hold`, `status=QA Running`, `field:developer`, `date:created`.

**"Are you sure?" (bottom of the file, optional).** When the AI is asked several times (`pickSamples` > 1),
`agree()` compares the answers. If they agree, go on; if they disagree, the AI wasn't sure, so the bot **asks the
user** "Which do you mean?" with one button per reading. It builds the form for each pick, compares metric and
filters (`formKey()`), and follows the `agreement` setting: `majority` (most picks win) or `unanimous` (any
disagreement asks). `optionQuestion()` writes each option as a question the user can click.

**Connected to:** `llm.ts`, `match.ts`, `examples.ts`, `verify.ts`, `metrics/catalog.ts`; used by `ask.ts`.
**You change it:** rarely. Prefer a note in `metrics/distinct.ts` or an example.

### `verify.ts`: step 4, code builds and checks the form
**What:** turns the AI's ticks into the form, and checks it **by structure**, not by words.
**How:** `buildForm()`:
- each item's tick becomes the metric, a filter, or the date the period is on; "none" → ask the user;
- two items choosing two different metrics → a problem → ask the user;
- a person related some other way (e.g. TL instead of developer) falls back to a person field the metric has;
- **base metric rule** (`baseMetric()`): if no item named a metric and the AI picked one that adds a rule nobody
  asked for, use the base metric ("how many domains per status" → All domains, not "Currently in QA");
- a condition that chose a **base metric** (which has no rule) takes its closest candidate instead ("open tasks" →
  Open domains), or is dropped when it only names what is counted ("cleared QA rounds");
- **two conditions, two metrics** (`resolveTwoMetrics()`): the one that loses least by becoming a filter of the
  other becomes that filter ("domains in R&D that are terminated" → Terminated + R&D work: yes), only if the filter
  is nearly as close as the metric (`filterSwapMargin`); otherwise the user is asked;
- count/list, grouping, ranking, average and period are copied **from the reading**, not from the AI's pick;
- a grouping by a field already fixed to one value is dropped ("how many did Ajay submit" isn't "per developer");
- follow-ups: `listPrevious()` ("list them"), and changing the previous form ("and for Ajay?");
- `recordsForm()` for details questions.

It returns the form plus `fixes` (what it cleaned up, for the logs), and `problem`, `unclear` or `ask` when the user
must be asked.
**Connected to:** `understand.ts`, `match.ts`, `periods.ts`, `metrics/catalog.ts`; used by `ask.ts` and by `agree()` in `understand.ts`.

### `check.ts`: step 5, checks the form against the real data
**What:** the last check before running: does the metric have these fields, and do the values exist?
**How:** `checkForm()`:
- people → real user ids (`refs.onePerson`, asks if ambiguous). The name must **appear in the question** (or the
  previous one), so the AI can't add a person nobody mentioned;
- project codes → task ids; yes/no fields → true/false; numbers and dates are validated;
- words → real stored values (`refs.resolveValue`);
- period tokens → exact date ranges (`periods.ts`);
- grouping, sorting, averages are checked against the metric.

It returns a **MetricQuery** (the fully resolved form). Errors: `FormProblem` (the form is wrong → ask the user),
`ClarifyError` / `UnknownValueError` (the question names something ambiguous or unknown → ask the user).
**Connected to:** `refs.ts`, `periods.ts`, `metrics/catalog.ts`; used by `ask.ts`; its output goes to `metrics/build.ts`.

### `periods.ts`: dates
**What:** turns period words into exact date ranges. The AI never does date maths.
**How:** `resolvePeriod()` understands `today`, `yesterday`, `this_week`, `last_month`, `last_7_days`, `2026`,
`2026-10`, `2026-10-15`… and returns `[start, end)`. `rangePeriod()` handles "between A and B".
`describePeriod()` writes a range for the answer.

---

## 5. `src/metrics/`: the menu and the counting

### `types.ts`: what a menu item looks like
**What:** the shape of a **metric** (menu item) and a **dimension** (something you can filter or group by).
**How:** a metric has an `id`, `label`, `aliases` (words people use), `description` (the rule in words), `source`
(the dashboard file it was copied from), `stages` (the database steps that select its rows), `defaultDate`, `unit`
(what one row is called: domains, tasks…), and optional `measures` (extra columns), `rate` (a percentage),
`companion` (a second line), `base` (counts every row of its unit) and `distinct` (how it differs from look-alikes).

### `catalog.ts`: the full menu
**What:** puts all metrics together in one list (`METRICS`) and gives helpers: `getMetric(id)`, `dimsOf(metric)`
(fields it can be filtered/grouped by), `datesOf(metric)`, `baseOf(unit)`. It also attaches the notes from
`distinct.ts` to each metric.
**Connected to:** almost every file in understanding and counting.

### `domains.ts`, `tasks.ts`, `reports.ts`: the menu items
**What:** the metrics themselves, grouped by what they count:
- `domains.ts`: domain status cards (Pending, On-Hold, QA Pass…), "Currently in delay", "Submitted on time",
  "Reopened", feasibility, sales outcomes, work time…
- `tasks.ts`: tasks (projects), approvals, escalations, and **people** (users).
- `reports.ts`: QA dashboard rounds and pass rate, QA records, performance report, developer summary, KPI, QA errors,
  doubts and time logs.
- `reports.ts` (bottom of the file): also POCs, annotations, activity logs, KPI targets and snapshots.

**You change them:** **this is where new questions are added.** Add a metric with its rule, then a test (see README).

### `distinct.ts`: how look-alike metrics differ
**What:** one short note per metric that is easily confused with another, e.g. *"Only the exact status QA Reject:
QA rejected the domain. The separate domain status Rejected is Rejected."*
**How:** shown to the AI when it picks (step 3), **never** used for matching (step 2), so a note mentioning the
other metric can't pull the wrong one closer.
**You change it:** when test reports show the AI choosing between two metrics that both fit the words.

### `dimensions.ts`: what you can filter and group by
**What:** every field of every collection: status, developer, TL, department, region, platform, task type, sales
outcome, role, active… and every date field (created, assigned, completed, target…).
**How:** each dimension says where the value lives in the database, its kind (person, project, fixed list, yes/no,
number, date), its allowed values and their synonyms. Some are **computed** (no record stores them, they are
calculated by the business rules at the top of the file), e.g. "R&D work", "Went through QA", "Assigned to QA".

**Business rules (top of the file):** rules copied from the dashboard backend that several metrics or filters use:
what counts as **feasible**, **R&D work**, **went through QA**, **assigned to a QA person**. Each is a piece of
database query. `tests/rules.test.ts` checks they give the same counts as the dashboard's own code.

**You change it:** to add a new filter or grouping (it then works for every metric of that collection), or when the
dashboard changes one of the business rules.

### `build.ts`: from form to database query
**What:** builds the MongoDB **pipeline** (a list of database steps) for a checked form. It's pure code with no
database access, so every shape is unit-tested.
**How:** the steps, in order: keep only live records (not deleted tasks) → join the domain's task if needed →
compute computed fields → the metric's own steps → filters → period → then either **count** (total, distinct tasks,
measures), **group** (per value, largest first) or **list** (the rows, at most `LIST_MAX` = 300).

### `run.ts`: running it
**What:** runs the pipeline on MongoDB and makes the results readable: ids → names / project codes, dates →
YYYY-MM-DD. Returns a `MetricResult` (count, groups or list) and the pipelines that ran (shown in logs and debug mode).
**Connected to:** `build.ts`, `refs.ts`; used by `ask.ts`.

---

## 6. `src/rag/`: searching project texts

"RAG" means *retrieval-augmented generation*: find the most relevant texts, then let the AI answer from them. Used
only for questions about **what projects say** (scope, requirements, descriptions), never for counts. Those answers
are labelled "a search, not a verified count".

**`index.ts`: the search index.** Its sections, top to bottom:

| Section | What it does |
| --- | --- |
| Shapes of the indexed records | The record types (`IndexedDoc`, `StoredDoc`). |
| Helpers to read raw values | Tiny helpers to read messy database values safely: `str()`, `num()`, `date()`, `idStr()`, `truncate()`, `sha256()` (a fingerprint of a text, to notice when it changed). |
| Allow-list | `PROJECTIONS`: the only fields ever read for search. Passwords, emails, phone numbers, credentials and file paths are deliberately left out. |
| Saving, loading and searching | Saves and loads the index (`data/index.json`) and finds the texts closest to a question (`search()`). |
| One readable text per record | `buildDocuments()`: one text per task, domain, person, QA record, POC…, with ids replaced by names. |
| Keeping it up to date | `syncIndex()`, at startup: re-embeds only records whose text changed, drops deleted ones, and rebuilds everything if the embedding model changed. `npm run reindex` forces a full rebuild. |

**`search.ts`: answering from it.** `searchDocs()` finds the closest records, gives them to the AI, and streams its
answer word by word.

---

## 7. `src/server/`: the web chat

Everything is in **`server.ts`**, in three parts:

| Part | What it does |
| --- | --- |
| The server (top) | A small web server with no framework. Serves the chat page (`public/`), and offers `POST /api/chat` (sends back progress, streamed text and the answer as **Server-Sent Events**, a way to push updates to the page while the bot works), `GET /api/health` (AI and database status), `GET /api/capabilities` (what the bot can answer) and `POST /api/session/clear`. |
| Sessions and queue | `Sessions` remembers each chat's **last question and form** (in memory only, cleared after a while or a restart), so follow-ups like "and for Ajay?" work. `Queue` handles **one question at a time**, because one local AI model serves one question at a time. |
| Chat log files (bottom) | `ChatLog` writes one readable log file per chat in `logs/chats/<date>/`: the reading, the form, problems, clean-ups, the database pipelines and the answer, so any wrong reply can be traced to the step that went wrong. |

---

## 8. How the files connect: who calls whom

```
main.ts ─┬─ config.ts, db.ts, llm.ts (startup checks)
         ├─ rag/index.ts (build and update the search index)
         ├─ server/server.ts (web chat: sessions, queue, logs) ─────────┐
         └─ terminal chat (inside main.ts) ─────────────────────────────┤
                                                                         ▼
                                                                      ask.ts
   ┌────────────────────┬──────────────────┬─────────────────────┬───────┴──────────┬──────────────┐
   ▼                    ▼                  ▼                     ▼                  ▼              ▼
understand/         understand/        understand/           understand/        records.ts     rag/search.ts
examples.ts         read.ts            match.ts              understand.ts       │              │
   │                    │                  │                 (pick + agree)      └─ refs.ts     └─ rag/index.ts
   └── llm.ts ──────────┴──────────────────┘                     │
                                                                  ▼
                                                     understand/verify.ts ── periods.ts
                                                                  ▼
                                                     understand/check.ts ── refs.ts, periods.ts
                                                                  ▼
                                                     metrics/build.ts ── metrics/catalog.ts
                                                                  ▼                 │
                                                     metrics/run.ts               domains.ts, tasks.ts,
                                                                  ▼               reports.ts, dimensions.ts,
                                                          answer.ts               distinct.ts, types.ts
```

`metrics/catalog.ts` (the menu) is read by almost every step: the matcher embeds it, the pick prompt shows it, the
checks validate against it, the query builder runs it.

---

## 9. Which file do I change?

| I want to… | Change |
| --- | --- |
| Teach the bot a question it got wrong | add it with its right form to `config/examples.json` (or `tests/cases.json`) |
| Add a new number people can ask for | a metric in `src/metrics/domains.ts` / `tasks.ts` / `reports.ts`, plus a test |
| Help it find a metric it misses | that metric's `label`, `aliases` or `description` |
| Stop it confusing two metrics | a note in `src/metrics/distinct.ts` |
| Add a new filter or grouping | `src/metrics/dimensions.ts` |
| Change a business rule | the rules at the top of `src/metrics/dimensions.ts`, or the metric's `stages`, plus `tests/rules.test.ts` |
| Change the AI model or a tuning knob | `config/model.json` |
| Change how answers look | `src/answer.ts` |
| Show more on a details card | `src/records.ts` |
| Change what document search may read | `PROJECTIONS` in `src/rag/index.ts` |

---

## 10. Words used in this guide

| Word | Meaning |
| --- | --- |
| **Metric** | One item on the menu: a number the bot knows how to count, with its exact rule. |
| **Form** | The request slip: metric + filters + grouping + period + count or list. |
| **Reading** | The AI's plain-words note of what the user wants (step 1). |
| **Candidate** | A menu entry offered to the AI for one part of the question (step 2). |
| **Embedding** | Text turned into numbers so that similar meanings are close; used to find candidates and examples. |
| **BM25** | A classic search-engine score for shared words; rare shared words count more. |
| **Base metric** | The metric that counts every row of a kind with no rule (All domains, Tasks, People). |
| **Pipeline** | The list of database steps MongoDB runs to count or list. |
| **Ollama** | The program that runs the AI models on your own machine. |
| **Silent wrong** | A wrong number stated with confidence. The most important mistake to avoid. |
