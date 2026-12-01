# Task-Management Chatbot (local RAG + exact analytics)

A command-line chatbot over the `ACT-TaskManagement` MongoDB. Everything runs locally: the LLM and embeddings come from [Ollama](https://ollama.com), the database is accessed **read-only**, and the code is strict TypeScript.

## How it works

No keyword routing: the model reads every question and writes a small JSON **query spec** against a **semantic layer**; code validates it, compiles it to a read-only Mongo query and runs it.

```
question ─► understand (local model, JSON output)
              prompt: relevant part of the schema + real values found in the question
                      + most similar verified examples + business definitions + today's date
          ─► query:  critic checks the spec against your words ─► compile ─► run on Mongo
                     error or suspicious empty result ─► back to the model with the problem (self-correction)
          ─► person / hierarchy / KPI: dedicated capabilities
          ─► descriptive questions: vector search over the index, model answers from the records
          ─► ambiguous: asks you which one you mean
answer = generic table/number + "Interpreted as: …" (how the question was understood)
```

| Piece | File |
|---|---|
| Semantic layer: entities, links, segments (overdue, under_development, delayed_ever…), metrics (qa_pass_rate…) | `src/semantic/model.ts` (+ fields in `src/analytics/catalog.ts`) |
| Query spec (what the model writes) | `src/semantic/spec.ts` |
| Compiler (validation, links, dates, safe Mongo) | `src/semantic/compile.ts` |
| Date tokens (`last_month`, `2026-05`, `last_7_days`…) | `src/semantic/dates.ts` |
| Prompt building + model call | `src/semantic/understand.ts` |
| Verified examples (few-shot) | `config/examples.json` (`src/semantic/examples.ts`) |
| Critic | `src/semantic/verify.ts` (+ `src/analytics/ground.ts`, `extract.ts`) |

**Teaching it:** add a question and its correct plan to `config/examples.json` (or promote reviewed question-bank rows, see below). Similar questions then follow that pattern; no code changes. New business terms go in `SEGMENTS`/`METRICS` in `src/semantic/model.ts`.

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
ollama pull gemma4:31b             # chat model (default; ~20 GB, needs a 32 GB+ Mac / GPU)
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
| `numCtx` | Context window in tokens | `8192` |
| `numPredict` | Max tokens in the answer (`-1` = unlimited; the planner uses 500, the follow-up rewrite 128) | `512` |
| `repeatPenalty` | Repetition penalty (not applied to the JSON planner) | `1.05` |
| `seed` | Fixed seed for repeatable output (`/set seed none` clears it) | unset |
| `keepAlive` | How long Ollama keeps the model loaded | `24h` |
| `think` | Thinking mode for models that support it (`false` = off, faster; unset = model default) | `false` |
| `routerMode` | `auto`, `rag` (retrieval only) or `tools` (analytics only) | `auto` |
| `answerMode` | `template` shows exact database results directly (fast, one model call); `llm` has the model phrase them (slower) | `template` |
| `maxToolIterations` | Retries when a tool call is invalid | `3` |
| `retrievalTopK` | Records retrieved per question | `6` |
| `minScore` | Minimum similarity for retrieved records | `0.3` |
| `maxContextChars` | Cap on retrieved text sent to the model | `6000` |
| `showSources` | Show tool calls and records | `false` |
| `logQueries` | Append each question, tool call and answer to `data/query-log.jsonl` | `true` |
| `systemPrompt` | Replace the answer prompt | built in |

An invalid value is rejected and the file is left unchanged.

## Performance (Apple Silicon, Gemma 4 31B)

Where the time goes and what keeps it low:

- **Model calls per question:** a standalone analytics question makes exactly one call (the JSON planner). The
  follow-up rewrite runs only when the message refers back to the conversation ("and On-Hold?", "what about her?")
  or doesn't name what it is about. Exact results are printed without a second call (`answerMode: template`).
  Self-correction still runs on errors and suspicious empty results.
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

Keep `numCtx` at 8192: planner prompts are ~2–4k tokens and RAG context is capped by `maxContextChars`. A larger
context costs memory per slot and doesn't help. Changing `numCtx` reloads the model, so keep it the same everywhere.

### Setup and run on the Mac (step by step)

```bash
# 1. Ollama server settings (once; then quit and reopen the Ollama app)
launchctl setenv OLLAMA_FLASH_ATTENTION 1
launchctl setenv OLLAMA_KV_CACHE_TYPE q8_0
launchctl setenv OLLAMA_KEEP_ALIVE 24h
launchctl setenv OLLAMA_NUM_PARALLEL 2
launchctl setenv OLLAMA_MAX_LOADED_MODELS 2

# 2. Models (once)
ollama pull gemma4:31b
ollama pull nomic-embed-text
ollama list                          # both must appear

# 3. Project (once)
cd ~/chatbot                         # wherever the repo is cloned
npm install
cp .env.example .env                 # then fill in MONGO_URI / MONGO_DB

# 4. Check everything
npm run typecheck
npx tsx tests/spec.ts                # compiler vs. direct Mongo (no LLM)
npx tsx tests/verify.ts              # builders and tools vs. live DB (no LLM)
npx tsx tests/extract.ts             # grounding / date parsing (no LLM)
npx tsx tests/golden.ts              # full chain with gemma4:31b (needs Ollama)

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
"perf": { "totalMs": 3120, "model": "gemma4:31b",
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
2. **business glossary** in `src/analytics/glossary.ts`, for example "team lead" resolves to `TL`, "completed" to `submitted`, "paused" to `On-Hold`, "tester" to `QA`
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

**App words are not filters.** "In the dashboard I see 219…", "the app shows…" do not filter on the task type
`Dashboard` or the platform `app`; "dashboard tasks" and "app domains" still do (`isAppReference` in
`src/analytics/extract.ts`).

**Questions about an answer get an explanation.** "Why?", "how did you calculate that?", "the dashboard shows a
different number" are planned as `explain`: the model explains the earlier answer from its "Interpreted as" line, the
business definitions and the data rules above, without inventing numbers (one extra model call, only for these).

## The safety net around the model

- **Critic** (`src/semantic/verify.ts`): values the user said must be the ones used ("under development" is not swapped for "in progress"), stated conditions are not dropped, invented fields are removed, dates come from exact parsing. Changes are shown as _Adjusted to match your question_.
- **Compiler** (`src/semantic/compile.ts`): only catalog fields, only generated read-only stages, time limit and row caps. Errors go back to the model as repair messages; a filtered query with zero results gets one second look.
- **Ambiguity is asked, not guessed:** a partial name matching several people, or a word matching several unrelated values, gets "Which one do you mean?" with the real options.
- **Every answer says how it was understood** (_Interpreted as: …_), so a wrong reading is visible immediately.

## Tests, the question bank and the learning loop

```powershell
npx tsx tests/spec.ts        # every example plan compiles; known ones equal direct Mongo counts (no model)
npx tsx tests/verify.ts      # engine and capabilities vs direct Mongo counts
npx tsx tests/extract.ts     # hints, critic repairs, clarifications, date parsing
npx tsx tests/golden.ts      # ~40 real questions end to end with the chat model
npx tsx tests/try.ts "your question" "another one"   # see the plan, result and timing
npx tsx tests/question-bank.ts                       # 374 generated questions -> spreadsheet for review
npx tsx tests/promote-examples.ts data/question-bank/bank-<date>.csv   # rows marked PASS become examples
```

Review loop: open the bank CSV, put PASS in "manual verdict" for correct answers (fix the "bot plan (JSON)" cell first if the plan was wrong), run the promote script. The bot learns those patterns immediately.

Every question, its plan, the calls made and the answer are appended to `data/query-log.jsonl` (turn off with `/set logQueries false`).

## Extending it

- **New field:** add it to the entity in `src/analytics/catalog.ts` (sensitive fields stay out of the catalog and `src/db/projections.ts`).
- **New business term:** add a segment or metric in `src/semantic/model.ts`.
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
| Count question answered vaguely | Run `/sources on` to see the route. Force tools with `/set routerMode tools` |
| Answers look stale after DB changes | Run `/reindex`. Counts from tools are always live. |
| Index seems wrong or corrupt | Delete `data/index.json` and run `npm start` |

## Security notes

- The DB user is read-only, and the code only issues `find`, `aggregate` and `countDocuments`.
- `users.originalPassword` holds plaintext passwords in the source database. This app never reads it, but it should be fixed at the source.
- Keep `.env` out of version control.
