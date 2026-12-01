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
ollama pull qwen2.5:3b-instruct     # chat model, about 1.9 GB (default, fast on CPU)
ollama pull nomic-embed-text        # embeddings, about 274 MB
ollama list                         # both must appear
```

Even faster, with weaker query planning: `ollama pull qwen2.5:1.5b-instruct`, then set `chatModel` to it in the web Settings drawer or `config/model.json`.
For better quality on a stronger machine: `ollama pull qwen2.5:7b-instruct` (roughly 25 s per question on CPU only).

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
| `chatModel` | Ollama chat model | `qwen2.5:7b-instruct` |
| `embedModel` | Ollama embedding model (changing it rebuilds the index on next start or `/reindex`) | `nomic-embed-text` |
| `baseUrl` | Ollama URL | `http://localhost:11434` |
| `temperature` | Randomness (analytics planning is capped at 0.1) | `0.2` |
| `topP`, `topK` | Sampling limits | `0.9`, `40` |
| `numCtx` | Context window in tokens | `8192` |
| `numPredict` | Max tokens in the answer (`-1` = unlimited) | `768` |
| `repeatPenalty` | Repetition penalty | `1.1` |
| `seed` | Fixed seed for repeatable output (`/set seed none` clears it) | unset |
| `keepAlive` | How long Ollama keeps the model loaded | `30m` |
| `routerMode` | `auto`, `rag` (retrieval only) or `tools` (analytics only) | `auto` |
| `answerMode` | `template` shows exact database results directly (fast, one model call); `llm` has the model phrase them (slower) | `template` |
| `maxToolIterations` | Retries when a tool call is invalid | `3` |
| `retrievalTopK` | Records retrieved per question | `8` |
| `minScore` | Minimum similarity for retrieved records | `0.3` |
| `maxContextChars` | Cap on retrieved text sent to the model | `9000` |
| `showSources` | Show tool calls and records | `false` |
| `logQueries` | Append each question, tool call and answer to `data/query-log.jsonl` | `true` |
| `systemPrompt` | Replace the answer prompt | built in |

An invalid value is rejected and the file is left unchanged.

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
