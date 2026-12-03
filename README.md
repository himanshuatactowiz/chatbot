# Task-Management Chatbot (local RAG + exact analytics)

A command-line chatbot over the `ACT-TaskManagement` MongoDB. Everything runs locally: the LLM and embeddings come from [Ollama](https://ollama.com), the database is accessed **read-only**, and the code is strict TypeScript.

## How it works

No keyword routing and no predefined question types: the model plans every question and writes real **MongoDB
aggregation pipelines**; the code validates and secures them, runs them read-only, and renders the exact results.

```
question ─► extract   values, people, project codes, dates found in the words (hints, no model)
         ─► plan      ONE model call, JSON output: route + 1-3 pipelines with macros
                      prompt: rules + full schema with real values + definitions (cached prefix)
                              + similar verified examples + previous answer (follow-ups, "why")
         ─► data:     validate ─► expand macros ─► secure ─► run (parallel, 20 s limit)
                      invalid / Mongo error / ignored hint / suspicious empty ─► plan again with the problem
                      ─► envelope: metric cards / tables / charts built from the results (no model)
                      ─► summary: 1-3 sentences streamed after the data; numbers not in the data are dropped
         ─► rag:      vector search over the index, model answers from the records
         ─► clarify / out of scope
```

| Piece | File |
|---|---|
| Plan schema (what the model writes) | `src/semantic/spec.ts` |
| Planner prompt + model call | `src/semantic/understand.ts` |
| Validator (stages, operators, fields, values) | `src/query/validate.ts` |
| Macros: `$user`, `$task`, `$inPeriod`, `$periodStart/End`, `$now`, `$segment` | `src/query/expand.ts` |
| Executor (live-record rule, allow-list projection, caps, cache, ids → names) | `src/query/execute.ts` |
| Collections and readable fields | `src/query/schema.ts` (+ `src/db/projections.ts`, `src/analytics/catalog.ts`) |
| Answer envelope + markdown | `src/answer/envelope.ts` |
| Guarded summary | `src/answer/narrate.ts` |
| Business terms as the TMS dashboard defines them (`$term`) | `config/glossary.json` |
| Field descriptions, known status values | `config/descriptions.json` |
| Record cards (route "record": a named task / website / person) | `src/semantic/record.ts` |
| Verified examples (few-shot) | `config/examples.json` |

**Safety.** The model only proposes pipelines. Allowed stages: `$match $group $project $addFields $set $unwind
$lookup $graphLookup(users) $sort $limit $skip $count $facet $bucket $sortByCount $replaceRoot`; `$out`, `$merge`,
`$where`, `$function`, `$unionWith` and other write/admin/JavaScript operators are rejected anywhere. Every
pipeline and every `$lookup` sub-pipeline starts with a `$project` of the allow-listed fields, so passwords,
credentials and other sensitive fields don't exist for the query; `$graphLookup` results are mapped down the same
way. Rows are capped at 200, each query has a 20 s limit, and the DB user is read-only.

**Accuracy.** Wrong field names, values that aren't stored values, names on id fields and plain-text dates get
precise repair messages, and the model corrects its plan (up to `maxToolIterations`). Every value recognised in the
question must be used or explained (`termsNotUsed`, e.g. "dashboard: refers to the app screen"). Dates in the
user's words must match the period used. The "Interpreted as" line and "Query used" show exactly what ran.

**Speed.** One model call for a single-number answer; tables get a short summary call that streams after the data
is already on screen. A repeated question reuses its validated plan (no model call); identical queries are cached
for 60 s; the static prompt prefix is reused by Ollama's KV cache.

**Teaching it:** add a question and its correct plan (pipelines) to `config/examples.json`. Similar questions then
follow that pattern; no code changes. Describe a field the model misreads in `config/descriptions.json`
(e.g. `tasks.oputputFormat` = "sample / output file format"); list every value the app uses for a field under
`_knownValues` there, so a status nobody holds today is still a valid filter (answer 0). Editing that file, or
`src/db/projections.ts`, triggers a schema rescan at the next start; the scan also refreshes itself hourly.

**Business terms** (pending, currently in delay, submitted delayed, reopened, escalated, QA dashboard rounds…) live in
`config/glossary.json`, copied from the TMS dashboard code (each entry names the file and function it comes from).
The planner writes `{"$term": "currently in delay"}` as a pipeline stage and the server puts the stored stages in
its place before validation, so the bot counts exactly like the dashboard card and never re-types the rule. The terms
named in a question (by name or alias) and the closest by meaning are shown to the planner with each question. When a
dashboard rule changes, edit the entry (no code change) and the plain-Mongo expectation in `tests/cases`.

Covered from the dashboard code: every Task page card (incl. Currently In Delay, Submitted Delayed, Reopened,
Escalated, Project Posted), the R&D Tasks page, Not / Partial Feasible, Sales Outcomes, the Performance report
(per developer: completed, on time, delayed, pending, terminated), the Developer Summary (submitted, delayed,
iterations, R&D completed), KPI inputs (feasibility / POC / R&D counts), the QA dashboard (rounds per QA person),
the TL table, the monthly chart, escalations and the task date filter. Not reproduced, by design: KPI **scores**
(monthly benchmarks, designation tiers, targets) and QA Team Performance **sessions** (parsed from QA history); the
bot gives the underlying counts and says the score is on that page. The dashboard also scopes what each role sees
(TL, Manager, department QA); the bot counts everything. `tests/cases/tms-dashboard.json` holds one question per
rule, written before QA asked them.

- **Index sync at startup:** documents are built from the DB (IDs resolved to names), hashed, and only new/changed ones are embedded. The index is stored in `data/index.json`.
- **Dynamic model settings:** `config/model.json` is re-read for every question.
- **Privacy:** only allow-listed fields are read. Passwords, credentials, file paths and URLs are never fetched.

## Prerequisites

| Need | Check |
|---|---|
| Node.js 20+ | `node -v` |
| Ollama running | `ollama --version` |
| Network access to the MongoDB host | `Test-NetConnection 172.28.161.32 -Port 27017` |

### Download the models (one time)

```powershell
ollama pull qwen3:8b                # chat model (~5 GB)
ollama pull nomic-embed-text        # embeddings, about 274 MB
ollama list                         # both must appear
```

On a CPU-only machine use a small model instead, e.g. `ollama pull qwen2.5:7b-instruct`, then set `chatModel` to it in the web Settings drawer or `config/model.json`.

## Setup

```powershell
cd d:\work\chatbot
npm install
copy .env.example .env      # skip if .env already exists
```

Edit `.env`:

```
MONGO_URI=mongodb://USER:PASSWORD@HOST:27017/ACT-TaskManagement?authSource=admin
MONGO_DB=ACT-TaskManagement
```

`.env` is git-ignored. Do not commit it.

Optional `.env` settings (restart the server after changing them):

| Variable | What it does | Default |
|---|---|---|
| `SHOW_DEBUG` | Show developer details in the web UI: "Query used", "Interpreted as" / notes, sources, the model and timing line, and the settings drawer (its `/api/config` and `/api/reindex` endpoints return 403 while this is off) | `false` |
| `CHAT_LOG` | Write every chat to its own file, `logs/chats/<date>/<time>_<chat id>.log`. Each question is logged with its time, plan, queries, errors, answer and timings | `true` |
| `CHAT_LOG_DIR` | Where the chat logs go | `logs/chats` |

## Run

```powershell
npm start                # sync index, then open the chat prompt
npm run reindex          # force a full rebuild of the index first
npm run typecheck        # strict TypeScript check
npx tsx tests/verify.ts  # check builders and tools against the live DB (no LLM needed)
```

**First run:** embeds about 6,900 documents. Expect a few minutes on CPU, with a progress line showing docs/s and ETA. **Later runs:** only changed documents are embedded, so startup takes seconds.

If Ollama is not running or a model is missing, startup stops with a message telling you what to run.

## Using the chat

```
you> How many domains are Terminated?
you> Which developers have the most domains in R&D status?
you> Who is assigned to project RD-001?
you> Show QA pass rate per QA person
you> Who reports to Krushil Gajjar?
you> Which domains are overdue?
you> What permissions does the QA role have?
you> Summarise the POC projects for E-Commerce
```

Each answer ends with a grey line showing the route (`analytics` or `rag`), the time taken, and the model and temperature used.

### Commands

| Command | Effect |
|---|---|
| `/config` | Show current settings |
| `/set <key> <value>` | Change a setting now, e.g. `/set temperature 0.7` |
| `/reset` | Restore defaults (empties `config/model.json`) |
| `/sources on\|off` | Show the tool calls and retrieved records behind each answer |
| `/reindex` | Re-sync the index with the database |
| `/help`, `/exit` | Help, quit |

Tip: run `/sources on` during a demo so the audience can see the exact query filters and numbers.

## Changing model parameters

Edit `config/model.json` or use `/set`. Either way it applies to the next question, with no restart.

| Key | Meaning | Default |
|---|---|---|
| `chatModel` | Ollama chat model | `gemma4:31b` |
| `embedModel` | Ollama embedding model (changing it rebuilds the index on next start or `/reindex`) | `nomic-embed-text` |
| `baseUrl` | Ollama URL | `http://localhost:11434` |
| `temperature` | Randomness (analytics planning is capped at 0.1) | `0.2` |
| `topP`, `topK` | Sampling limits | `0.9`, `40` |
| `numCtx` | Context window in tokens: prompt **and** reply together (see [Token limits](#token-limits)) | `16384` |
| `numPredict` | Reply cap for calls without their own cap: RAG answers (`-1` = unlimited) | `512` |
| `plannerMaxTokens` | Reply cap for the planner's JSON plan. A plan cut off at the cap is retried once with double the cap | `2048` |
| `summaryMaxTokens` | Reply cap for written summaries (`answerMode: llm`); short summaries use at most 160 | `400` |
| `maxContinuations` | A text reply cut off by its cap is continued up to this many times (`0` = never) | `2` |
| `repeatPenalty` | Repetition penalty (not applied to the JSON planner) | `1.05` |
| `seed` | Fixed seed for repeatable output (`/set seed none` clears it) | unset |
| `keepAlive` | How long Ollama keeps the model loaded | `24h` |
| `think` | Thinking mode for models that support it (`false` = off, faster; unset = model default) | `false` |
| `routerMode` | `auto`, `rag` (retrieval only) or `tools` (analytics only) | `auto` |
| `answerMode` | Data is always shown first. `narrate` adds a 1-3 sentence summary for tables (numbers not in the data are dropped); `template` no summary (fastest); `llm` a longer summary | `narrate` |
| `maxToolIterations` | Retries when a tool call is invalid | `3` |
| `retrievalTopK` | Records retrieved per question | `6` |
| `minScore` | Minimum similarity for retrieved records | `0.3` |
| `maxContextChars` | Cap on retrieved text sent to the model | `6000` |
| `showSources` | Show tool calls and records | `false` |
| `logQueries` | Append each question, tool call and answer to `data/query-log.jsonl` | `true` |
| `systemPrompt` | Replace the answer prompt | built in |

An invalid value is rejected and the file is left unchanged.

## Performance (Qwen 3 8B)

Where the time goes and what keeps it low:

- **Model calls per question:** one planner call (follow-ups are resolved by the planner itself from the previous
  answer; there is no separate rewrite call). Single numbers and simple rankings/lists need nothing else (rankings
  use a deterministic template summary); multi-query comparisons and "why" questions get a short summary that
  streams after the data is shown (`answerMode: narrate`; `template` turns it off). A repeated question reuses its
  validated plan (0 calls). Self-correction still runs on errors and uncertain empty results.
- **Prompt prefix reuse:** the planner prompt starts with a fixed block of rules, so Ollama reuses its KV cache and
  only evaluates the per-question part. Few-shot plans are sent without empty fields.
- **Embedding caches:** the question is embedded once (shared by example search, self-correction rounds and
  retrieval; LRU of 1000 in memory). Example vectors are stored in `data/example-embeddings.json`, keyed by model and
  question hash: only new or edited examples are embedded, and a different `embedModel` discards the file.
- **Vector search:** vectors are packed into one `Float32Array` at startup; top-K selection without a full sort.
- **MongoDB:** one pooled connection (2–16 sockets), value lists and the user list are loaded once (concurrent
  first loads share a query). A command monitor counts queries per question and flags any non-read command.

### Recommended Ollama server settings (macOS)

```bash
launchctl setenv OLLAMA_FLASH_ATTENTION 1      # faster attention, less memory
launchctl setenv OLLAMA_KV_CACHE_TYPE q8_0     # half-size KV cache, negligible quality loss
launchctl setenv OLLAMA_KEEP_ALIVE 24h         # never unload between questions
launchctl setenv OLLAMA_NUM_PARALLEL 2         # 2 cache slots: the planner's prompt prefix survives a rewrite/answer call
launchctl setenv OLLAMA_MAX_LOADED_MODELS 2    # chat + embedding model stay loaded together
# then quit and reopen the Ollama app
```

Keep `numCtx` at 16384: planner prompts (rules + compact schema + examples) are ~4k tokens and RAG context is capped by `maxContextChars`, leaving ample room for output without truncation. Changing `numCtx` reloads the model, so keep it the same everywhere.

### Token limits

Two different numbers:

- **`numCtx`: the context window.** Prompt and reply must fit in it together. Ollama does not reject a prompt that
  is too long: it silently drops text from the **beginning**, which for the planner is its rules. So every planner
  prompt is measured first (token estimate learned from Ollama's real counts) and, if prompt + reply cap would pass
  90% of `numCtx`, the least important parts shrink in this order: examples 5 → 3, business-term definitions 4 → 2,
  the previous answer → its short form (no earlier questions, shorter queries), examples → 1, schema value lists
  25 → 8 per field. The rules never shrink. If it still cannot fit, the user gets a clear message naming the setting
  to change instead of a wrong answer. Each shrink step shows in the chat log's `PERF` line.
- **Reply caps** (`plannerMaxTokens`, `summaryMaxTokens`, `numPredict`): the most the model may write in one
  reply. When a reply stops at its cap (Ollama `done_reason: "length"`), it is handled the way hosted APIs handle
  `max_tokens`: a text reply is **continued** (the partial reply goes back as the model's own message with "continue
  exactly where it stopped", up to `maxContinuations` times, and the new tokens keep streaming); a JSON plan is
  **retried once with double the cap** (a half-written JSON cannot be continued reliably under a schema), then
  asked for a simpler single query. Cut-offs are counted in the `PERF` line ("N reply cut off at the token cap").

Planner prompts are ~4–5k tokens and the longest plan seen was ~630 tokens, so the defaults leave plenty of room.
Raising `numCtx` costs memory (the KV cache grows with it); `OLLAMA_FLASH_ATTENTION=1` and
`OLLAMA_KV_CACHE_TYPE=q8_0` above roughly halve that cost. `npx tsx tests/budget.ts` tests all of this without a
model.

### Setup and run on the Mac (step by step)

```bash
# 1. Ollama server settings (once; then quit and reopen the Ollama app)
launchctl setenv OLLAMA_FLASH_ATTENTION 1
launchctl setenv OLLAMA_KV_CACHE_TYPE q8_0
launchctl setenv OLLAMA_KEEP_ALIVE 24h
launchctl setenv OLLAMA_NUM_PARALLEL 2
launchctl setenv OLLAMA_MAX_LOADED_MODELS 2

# 2. Models (once)
ollama pull qwen3:8b
ollama pull nomic-embed-text
ollama list                          # both must appear

# 3. Project (once)
cd ~/chatbot                         # wherever the repo is cloned
npm install
cp .env.example .env                 # then fill in MONGO_URI / MONGO_DB

# 4. Check everything
npm run typecheck
npx tsx tests/validate.ts            # safety: rejected operators, sensitive fields unreachable (no LLM)
npx tsx tests/pipelines.ts           # every example pipeline runs; known ones equal direct Mongo (no LLM)
npx tsx tests/verify.ts              # builders and tools vs. live DB (no LLM)
npx tsx tests/extract.ts             # grounding / date parsing (no LLM)
npx tsx tests/golden.ts              # full chain with configured model (needs Ollama)

# 5. Run
npm start                            # web UI at http://localhost:47831
npm run cli                          # terminal chat instead
npm run reindex                      # only if you want a full index rebuild
```

No index rebuild or model migration is needed for these optimizations: the embedding model is unchanged, and
`data/example-embeddings.json` is created automatically on the first start.

To inspect timings of recent questions:

```bash
tail -n 5 data/query-log.jsonl | node -e "require('readline').createInterface({input:process.stdin}).on('line',l=>{const e=JSON.parse(l);console.log(e.question,'→',JSON.stringify(e.perf?.stages),e.perf?.llmCalls,'LLM calls')})"
```

### Per-question metrics

Every entry in `data/query-log.jsonl` has a `perf` object:

```json
"perf": { "totalMs": 3120, "model": "qwen3:8b",
  "stages": { "extraction": 4, "exampleSimilarity": 38, "embedding": 31, "understand": 2950, "verification": 3, "mongoQuery": 41 },
  "llmCalls": 1, "embeddingCalls": 1, "embeddingCacheHits": 1, "dbCalls": 2,
  "promptTokens": 612, "outputTokens": 54, "tokensPerSecond": 19.8,
  "llm": [{ "stage": "understand", "ms": 2950, "promptTokens": 612, "outputTokens": 54, "tokensPerSecond": 19.8, "promptTokensPerSecond": 310, "loadMs": 0 }] }
```

(Illustrative numbers.) Stages: `rewrite`, `understand`, `answer` = time in the model for that step; `embedding` is
included in `exampleSimilarity` / `retrieval`; `promptTokens` is the number of tokens Ollama actually evaluated, so it
drops when the prompt prefix was reused. `loadMs` > 0 means the model was (re)loaded. The CLI prints a one-line
summary after each answer; in the web UI, hover the timing line under an answer.

## Project layout

```
config/model.json        live model settings
data/index.json         generated vector index (git-ignored)
src/main.ts             startup: check Ollama, connect, sync index, start chat
src/config/             settings schema and hot-reload loader
src/db/                 read-only Mongo client and allow-list projections
src/index/              document builders, vector store, incremental sync
src/llm/                Ollama chat/embedding factories
src/semantic/           semantic layer, query spec, compiler, date tokens, prompt + model call, examples, critic
src/analytics/          field catalog, value resolution engine, extractor (hints), person/hierarchy/KPI capabilities
src/graph/              LangGraph flow: rewrite, extract, understand, query/capability/retrieve, respond
src/chat/repl.ts        chat loop and slash commands
config/examples.json    verified question -> plan examples (few-shot; grows from reviews)
tests/                  live-DB checks, compiler test, end-to-end golden set, question bank, promote script
```

## Semantic matching (wording doesn't have to match the data)

Filters resolve what you say to what is stored, in this order:

1. exact match (ignoring case, spaces and plurals)
2. stored values seen in the schema scan (and `_knownValues` in `config/descriptions.json`); business terms with a dashboard meaning are `config/glossary.json` terms (see "Business terms" above)
3. text containment
4. **embedding similarity** with your embedding model, for wording nobody anticipated, with a confidence threshold. Unclear matches are rejected with a "Did you mean…" hint and the model retries.

Field names ("deadline", "website address", "country") and entity names ("employees", "projects") are matched the same way. To teach it new vocabulary, add the phrase to `GLOSSARY` for that field.

## Business definitions (segments and metrics)

Defined once in `src/semantic/model.ts`; the model combines them freely with any other condition:

| Name | Meaning |
|---|---|
| `under_development` | domain status `Under-Development` **or** `in-progress` (both are used) |
| `open_domain` / `finished_domain` | status not / is `submitted` or `Terminated` |
| `overdue` | still open and target date passed ("late", "behind schedule") |
| `delayed_ever` / `rejected_ever` | delayed / rejected at least once, whatever the current status |
| `completed_task` / `open_task` | the task has / has no `completeDate` (tasks have no status) |
| `qa_pass_rate`, `avg_qa_minutes`, `avg_delays` | metrics |

So "domains submitted after a delay" = status submitted + `delayed_ever`; "R&D tasks with more than 3 domains" = domains grouped by project code, where task.department is R&D, keeping groups with more than 3.

**Data quirks worth fixing at the source** (the app is read-only): two statuses for active development, the `delayed` status used for 1 domain, three spellings of "Once-Off", and a user whose `department` is `Admin@123`.

**Records of deleted tasks are not counted.** The app deletes a task without deleting its domains, so those domains (and
their QA records) stay in the collections, but the app's dashboard never shows them. Every count, list, breakdown,
person overview and the search index leave them out (`QueryEngine.orphans()`), so numbers match the dashboard
(example: 220 `Terminated` domain records, 219 live; the extra one, `https://fghjk`, belongs to a deleted task). The
tests compute their expected numbers with the same rule (`tests/live.ts`).

**App words and "why" questions are handled by the planner.** "In the dashboard I see 219…" is not filtered on the
task type `Dashboard`: the plan lists it in `termsNotUsed`. "Why is your number different?" gets diagnostic queries
built from the previous answer's queries and results, and the summary explains them.

## The safety net around the model

- **Validator** (`src/query/validate.ts`): read-only stages only, no server-side JavaScript or writes, allow-listed collections and fields, stored values only, people and project codes through macros. Errors go back to the model as repair messages; a filtered query with zero results gets one second look.
- **Executor** (`src/query/execute.ts`): allow-list projection at the start of every pipeline and lookup, records of deleted tasks excluded, 20 s limit, 200-row cap.
- **Coverage check**: every value, person, project code and date recognised in the question is used by the plan or explained in `termsNotUsed`; the period used must equal the one in your words.
- **Ambiguity is asked, not guessed:** a partial name matching several people, or a word matching several unrelated values, gets "Which one do you mean?" with the real options.
- **Every answer says how it was understood** (_Interpreted as: …_), so a wrong reading is visible immediately.

## Tests, the question bank and the learning loop

```powershell
npx tsx tests/validate.ts    # validator / executor safety (no model)
npx tsx tests/pipelines.ts   # every example pipeline runs; known ones equal direct Mongo counts (no model)
npx tsx tests/budget.ts      # token limits: prompt trimming, cut-off continuation, retries (no model, no DB)
npx tsx tests/verify.ts      # engine and capabilities vs direct Mongo counts
npx tsx tests/extract.ts     # hints, critic repairs, clarifications, date parsing
npx tsx tests/golden.ts      # real questions end to end with the chat model, incl. every QA case in tests/cases/
npx tsx tests/golden.ts qa1202          # one QA round (filter matches case ids and question text)
npx tsx tests/golden.ts qa1202 --dry    # no model: print what each QA case expects, from the live DB
npx tsx tests/import-qa-sheet.ts sheet.tsv --date 2026-12-05   # QA sheet (tab-separated) -> tests/cases/qa-<date>.json
npx tsx tests/try.ts "your question" "another one"   # see the plan, result and timing
npx tsx tests/question-bank.ts                       # 374 generated questions -> spreadsheet for review
npx tsx tests/promote-examples.ts data/question-bank/bank-<date>.csv   # rows marked PASS become examples
```

**QA sheets become tests.** Every QA round is kept in `tests/cases/qa-<date>.json`: the question, what QA expected,
what the bot said, and an `expect` written as plain Mongo (see `tests/cases.ts`) that golden.ts evaluates live, so the
case stays right as data changes. Import a pasted sheet with `tests/import-qa-sheet.ts`, write `expect` for each new
row, and set `status` to `active`. Rows that depend on a dashboard definition nobody has confirmed stay
`awaiting-definition`: they run and are listed separately, but don't count as passes. `tests/pipelines.ts` also
checks, without the model, that every QA question naming a task or website gets the expected values on its record card.

Review loop: open the bank CSV, put PASS in "manual verdict" for correct answers (fix the "bot plan (JSON)" cell first if the plan was wrong), run the promote script. The bot learns those patterns immediately.

Every question, its plan, the calls made and the answer are appended to `data/query-log.jsonl` (turn off with `/set logQueries false`).

## Extending it

- **New field:** add it to the entity in `src/analytics/catalog.ts` (sensitive fields stay out of the catalog and `src/db/projections.ts`).
- **New business term:** an entry in `config/glossary.json` (term, aliases, collection, meaning, source, stages) plus a verified example in `config/examples.json` and a plain-Mongo case in `tests/cases`. `npx tsx tests/validate.ts` checks that every term validates and runs.
- **New phrasing the model gets wrong:** add a verified example to `config/examples.json`.
- **A capability a flat query can't express** (like the reporting chain): add a tool in `src/analytics/tools.ts` and a plan kind in `src/semantic/spec.ts`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Cannot reach Ollama` | Start it with `ollama serve`, or open the Ollama tray app |
| `Chat model ... not found` | `ollama pull <model>` as shown in the error |
| `MONGO_URI is not set` | Create `.env` as shown above |
| Mongo timeout | Check you are on the VPN or LAN that can reach the DB host and port 27017 |
| Answers are slow | Use a smaller model (`llama3.2:3b`), lower `numPredict`, or lower `retrievalTopK` |
| "does not fit the model's context window" | Raise `numCtx` (e.g. 24576) or lower `plannerMaxTokens` |
| `PERF` says "reply cut off at the token cap" | Raise `plannerMaxTokens` / `summaryMaxTokens` (or `maxContinuations`) |
| Count question answered vaguely | Run `/sources on` to see the route. Force tools with `/set routerMode tools` |
| Answers look stale after DB changes | Run `/reindex`. Counts from tools are always live. |
| Index seems wrong or corrupt | Delete `data/index.json` and run `npm start` |

## Security notes

- The DB user is read-only, and the code only issues `find`, `aggregate` and `countDocuments`.
- `users.originalPassword` holds plaintext passwords in the source database. This app never reads it, but it should be fixed at the source.
- Keep `.env` out of version control.
