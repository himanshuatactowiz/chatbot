# Plan: Phase 2 of form understanding (general machinery, knowledge in data)

> **Historical document (plan written 2026-12-03).** It describes the code as it was then (one-call form filling, `hints.ts`,
> `shortlist.ts`, evidence quotes, dashboard pages). The current design is in [README.md](../README.md),
> [docs/CODE-GUIDE.md](CODE-GUIDE.md) and [docs/ARCHITECTURE-BRAINSTORM.md](ARCHITECTURE-BRAINSTORM.md). Kept for the
> reasoning behind later changes; file and line links in it may no longer exist.

This plan replaces the "Proposed fixes and estimates" section of `docs/audit-2026-12-03.md`. Plan only: no code has been changed.

Code audited: `semantic-layer` @ `e2f76e1`. Line numbers below refer to that commit.

## 0. Context

The audit of the 2026-12-03 `test:forms` run found 82 misses. 37 of them are silent wrong numbers. Most of these
come from the code, not from the model:

- Global enum hints tell the model to add filters it doesn't need (R0).
- Hand-written rules convert values in ways that are wrong in some cases (`rndAsPage`).
- Quote checks only test that a quote appears in the question. They never test that the quote supports the value.
- The test runner doesn't run what production runs.

The proposed fixes in the audit were more word lists. This plan replaces them with a few general mechanisms:

- examples retrieved by embedding
- a form schema built per metric
- checks derived from the catalog and from real database values
- a round-trip check
- answers designed so that some choices stop mattering

After this work, a failure is fixed by adding an example or a catalog entry, not by writing code.

**Principle (non-negotiable).** Code contains only general machinery. All knowledge lives in data: the catalog and
labelled examples. Correctness comes from structure: the JSON schema, the pipeline stages and real database values.
It does not come from word lists.

### Decisions recorded

| # | Decision | Effect on this plan |
|---|---|---|
| 1 | Target `<MODEL NAME>` on `<MACHINE>`. Add a report header. Fail when the config file is missing. | Phase A. **The model and machine are still placeholders**: see open question Q1. |
| 2 | "manager" becomes an alias of `reportsTo`, on users only | Phase D (dimension aliases). Fixes ho-41. |
| 3 | core-22: mirror the dashboard's "Completed" card | Checked: the home dashboard's **Completed** card is the sum of the per-developer `submitted` counts (`Frontend/src/components/home/hooks/useDashboard.ts:43`, shown as "Completed" in `Dashboard.tsx:126`; backend `getDeveloperDomainStats` counts status `submitted`/`completed`, `taskController.js:4311-4314`). So **"completed domains" = `submitted` (status, snapshot)**, which is the current alias (`domains.ts:52`). How "completed last month" is handled: see Phase D5 and open question Q2. |
| 4 | qa1202-04 expected key becomes `https://www.bershka.com/sa/en/` | Phase A (data). |
| 5 | tms-21: accept both forms if they give the same answer. Expected form becomes `total` + `page=rnd_submitted` + developer. | Phase A (data + same-answer score). |
| 6 | Equivalence is decided by running both forms and comparing results. "Form exact" and "same answer" are scored separately. | Phase A. |
| 7 | New catalog fields: aliases that imply a filter, per-dimension aliases, `kind`, `defaultPerson`. Rename `domainEscalationCount`. | Phases C–D. Renamed to `escalationCount`. |

---

## 1. Target pipeline (end state)

```
question
  │  entities (code, no model): URLs → URL parser → stored sites (refs) → [URL1]
  │                             codes / people → matched against refs values → spans + typed text
  ▼
embed(question, entity spans masked)  ── 1 embedding call
  │  → top-k similar labelled examples (held-out excluded; leave-one-out in tests)
  │  → metric shortlist: similarity to metric texts + the metric's example questions
  ▼
Stage 1 (model): intent, metric (enum = shortlist), metricQuote, page, mode (only when there is a previous form)
  ▼
Stage 2 (model, skippable): schema built from that metric's collection only:
        fields, value enums (fixed values / found entities / yes-no), groupBy, dateField, period
  ▼
checks (code, catalog-driven):
  evidence matcher → evidence used once (+ `implies` data) → redundancy from $match
  → snapshot/event + date parser → person field (defaultPerson) → records resolve against refs
  ▼
checkForm (unchanged contract) → "Understood" sentence
  ▼
round-trip check (model, configurable; skipped for intent + metric only)
  ▼
runMetric (unchanged pipelines) → answer: count + first N rows; groups: full sorted table, top and bottom highlighted
```

---

## 2. Inventory of static understanding code to remove

"Replacement" names the general mechanism (and phase) that takes over. A line that is **kept** says why.

### `src/understand/hints.ts`
| Line | What it is | Replacement |
|---|---|---|
| :12 | `STOP` word list (task, lead, open, total…) that hides words from people matching | D2: people are matched against refs names. A token that is also catalog vocabulary only counts as a name when it sits next to another name token. That condition comes from catalog data, not a list. |
| :14 | `wordsOf` regex tokenizer | D1: one shared tokenizer in `evidence.ts` |
| :16-45 | `enumsIn`: sliding windows over the synonyms of **every** collection (Dice ≥ 0.85; ≤ 3 chars exact) | **B: deleted.** D1: quote ↔ value uses the synonyms of the chosen metric's fields only |
| :50-56 | People hint: substring / word ≥ 3 letters, with STOP | D2: `entities.ts`, word-level match against refs |
| :57 | `dates: datesIn(question)` | B: removed from the hints. D5: date parser |
| :63 | `websites: <raw url>` in the prompt | D2: URL placeholders `[URL1]` |
| :66 | `values: "x" -> field=value` in the prompt | **B: deleted** |

### `src/understand/understand.ts` (prompt rules)
| Line | Rule | Replacement |
|---|---|---|
| :15-16 | `dimLine` / `dimsText`: bare field ids for every collection | C: Stage 2 lists only the chosen metric's fields, with label, hint and aliases |
| :19, :23, :26-28 | Full catalog, pages and extra dims in every prompt | C: Stage 1 gets the shortlist. Stage 2 gets one metric. |
| :33 | Domain prose ("A task … has domains (websites)…") | C: kept as one short generic line in Stage 1. The "websites" equivalence becomes data (the `total` aliases). |
| :62 | Status-word → metric rule; "per status" → total | C: examples |
| :63 | Page rule with worked phrases | C: examples + page aliases |
| :64 | "R&D means three different things" | C: examples. D3/D4: evidence-once and redundancy. |
| :65 | "Copy names…", op cue words ("except", "not in", "more than 2" → gte 3); "If Recognised … lists … enum value, use it" | C: op enum in the schema + examples. The hint clause is deleted in B. |
| :66 | groupBy cue words ("per X", "X wise", "which X has the most"), timeBucket cues, "top N" | C: examples. D1: groupBy evidence = dimension aliases + example quotes. |
| :67 | Aggregates and having cue words | C: examples |
| :68 | show/list cue words; sortBy cue words (least, lowest, worst…) | E: count answers show rows and grouped answers show the full sorted table, so these choices stop being failures. C: examples. |
| :69 | dateField cue words ("completed, target (due)…") | D5: `DateField.aliases` (catalog) |
| :71 | Follow-up rule with cue examples | F: `mode: new \| modify` |
| :73-88 | 15 hand-written examples | C: retrieved examples from the bank |
| :106-109 | "Likely metrics" / "Likely page" from the exact-substring shortlist | C: embedding shortlist becomes the Stage 1 enum |

### `src/understand/shortlist.ts`
| Line | What | Replacement |
|---|---|---|
| :8 | `norm` regex | D1 tokenizer |
| :13-30 | Exact-substring alias shortlist, scored by word count | C: embedding shortlist (`candidates.ts`) |
| :33-43 | `likelyPage`, exact substring | C: pages are offered in Stage 1 with their aliases. D1: page evidence = page aliases + example quotes. |

### `src/understand/verify.ts`
| Line | What | Replacement |
|---|---|---|
| :18-19 | `compact` / `wordsOf` regexes | D1 tokenizer |
| :26-50 | `quoteIn`: character windows, Dice ≥ 0.85, word fallback only for 2+ words | D1: word-level Damerau-Levenshtein; quote must also match the **value's** vocabulary |
| :52 | `SUBJECT_WORDS` regex | F: deleted |
| :53 | `FOLLOW_UP_WORDS` regex | F: deleted |
| :56 | `isFollowUp` | F: Stage 1 `mode` |
| :58 | `DEPARTMENT_WORDS` regex | D3/D4: deleted |
| :66-72 | `rndAsPage` (department=R&D → page; in-R&D next to another status → page) | D3: evidence-once. D4: redundancy from `$match`. C: examples cover "in rnd + terminated" → page. |
| :81-83 | `same` / `inPreviousFilter` / `inPreviousRecord` | F: merge (carried slots need no new evidence) |
| :85-93 | Record quote check only | D2: a record must resolve against refs |
| :99-103 | Metric quote check (quote present in the question) | D1: metric evidence = label / aliases / example quotes found in the question (fixes core-28) |
| :110-112 | Page on a non-domain metric | C: impossible by construction (no `page` property in the Stage 2 schema) |
| :118-122 | Follow-up keeps the previous page when `isFollowUp` | F |
| :125, :134-137 | Status-only redundancy (`setsStatus`) | D4 |
| :129-133 | `rndAsPage` call site | D3/D4 |
| :139 | Filter quote present in the question | D1: quote ↔ value |
| :144-152 | Person value trimmed to the words of the quote | C/D2: the person value is an enum of typed name spans from refs; refs raise `ClarifyError` for "Ajay" |
| :155-161 | Dedupe identical filters | **Kept**: general |
| :164-180 | Period quote and resolution; **the `from/to` bug at :171-172** | D5: date parser |
| :181-187 | dateField dropped when it equals the default | D5: snapshot/event |
| :190-208 | groupBy / aggregates / having: quote present | D1: groupBy quote ↔ dimension aliases + example quotes. Numbers: the quote must contain the number. |
| :219-230 | Codes and sites unused → problem | **Kept, reworked (D2)**: every found entity must be used. This is general and uses real values. |
| :234-242 | People unused → problem | Kept, reworked (D2), as above |
| :245-247 | Dates found but no period → problem | B: deleted. D5: the parser proposes the period. |
| :248-257 | Enum hint unused → problem | **B: deleted** |

### `src/understand/check.ts`
| Line | What | Replacement |
|---|---|---|
| :46-47 | `YES` / `NO` regexes | C: bool values are the enum `yes \| no` in the schema. The regex parses only that enum. |
| :50-55 | `grounded()` (value written in the question) | C: user and task values are enums of found entities. Kept as an assertion (defence in depth). |
| :64, :74, :123, :131, :138 | Field or page not on the metric → `FormProblem` | C: impossible by construction. Kept as assertions that should never fire, and logged if they do. |
| :158-162 | dateField fallback note | D5 |

### `src/understand/periods.ts`
| Line | What | Replacement |
|---|---|---|
| :13-44 | `resolvePeriod`: **the form's own token grammar** (today, last_month, YYYY-MM…) | **Kept**: it parses a format we define, not the question |
| :64-80 | `datesIn`: month-name regexes over the question | D5: date-parsing library (chrono-node, Q5) plus period-token aliases as catalog data |

### `src/refs.ts`
| Line | What | Replacement |
|---|---|---|
| :136 | Project-code normalising regex | D2: lookup by a normalised key built from the stored codes |
| :145 | `codesIn` pattern `[A-Za-z]{2,6}\s?-\s?\d{1,5}` | D2: tokens are looked up in the code index built from the database |
| :157 | `findSites` separator list (`/ - ? &`) | D2: WHATWG `URL` parser + host/path prefix against stored sites |
| :164 | `urlsIn` greedy `\S+` regex | D2: `URL` parser on whitespace tokens, accepted only when the host is a stored site host |

### Elsewhere
| Location | What | Replacement |
|---|---|---|
| `src/ask.ts:131-132` | `groundOf` adds the previous question and its filter values | F: only carried slots are grounded by the previous form |
| `src/ask.ts:146-171` | Loop: verify → answer → one repair | A: split into `understandQuestion()` (shared with the runner) and `answerQuery()` |
| `src/answer.ts:136-137` | "largest" or "lowest" chosen from `sortBy` | E: full table with both top and bottom highlighted |
| `src/metrics/dimensions.ts:69` | `web: ['web','website']` | B (data): remove `website` |
| `src/metrics/dimensions.ts:108` | `domainEscalationCount` | C (data): rename to `escalationCount` |
| `tests/form-compare.ts:6-8` | Filter compare ignores `op`; period compared as a string | A |
| `tests/forms.ts:43-51` | Skips `checkForm` and drops the second problem | A |
| `src/metrics/run.ts:26-34` | `USER_ROLES_FOR_DIM` (roles listed for includeZero) | Not about understanding, so out of scope. Optional later move to data (`Dimension.roles`). |

---

## 3. Phases

Every phase ends with the **gates** below. A phase is merged only when all of them pass:

- `npm run typecheck`
- `npm test`: unit tests, including `pages.test.ts` and `metrics.test.ts` parity, unchanged
- `npm run test:answers`: green
- `npm run test:forms` on the target model, with the report saved and compared with the previous phase

Each phase is a separate branch/PR, with catalog and data changes in **separate commits** from code, so either can
be reverted on its own.

**Scores** (introduced in Phase A, reported for each bucket: tuned, new held-out, old held-out):

| Score | Meaning |
|---|---|
| **form exact** | Every compared slot equals the expected form |
| **same answer** | Running both forms gives the same result |
| **refused** | The second problem, check or `FormProblem` gave "I couldn't match…" |
| **clarified** | `ClarifyError` / `UnknownValueError` |
| **error** | Exception or timeout |
| **silent wrong** | Answered, with a result different from the expected one. **The safety score: it must never go up.** |
| **latency** | p50 / p90 per path, and model calls per question |
| **metric recall@k** | From Phase C: the expected metric is in the Stage 1 shortlist |

---

### Phase A: measure honestly first

**Goal.** `test:forms` measures what production does, reports trustworthy and comparable numbers, and records a
baseline on the intended model with the current code.

**Files**
- `src/ask.ts`: extract `understandQuestion(ctx, question, previous, opts)`. It runs hints → understand → verify →
  check → one repair, and returns `{ form, query? , outcome: 'ok'|'refused'|'clarify'|'error', attempts, problems,
  fixes, calls: CallTiming[] }`. `ask()` calls it and then runs the metric. **Production and the runner share one
  code path.**
- `src/llm.ts`: `chatJson` reports Ollama's `prompt_eval_count`, `prompt_eval_duration`, `eval_count` and
  `eval_duration` through an optional callback. Add `modelInfo(cfg)`, which reads `/api/tags` and returns the digest.
- `src/config.ts`: `loadConfig()` throws `Config file not found: <absolute path>` when `config/model.json` is missing.
  Env vars remain lower-priority defaults when the file exists.
- `tests/forms.ts`: rewritten on top of `understandQuestion`. Adds the header, the outcome classification and the
  same-answer score.
- `tests/form-compare.ts`:
  - compares periods by **resolved range** (both sides resolved against the same `now`), including `dateField`
    after the default is applied
  - compares filters with `op`
  - compares `sortBy`, `limit` and records using the site key without glued text
- `tests/result-compare.ts` (new): runs `answerForm` / `checkForm` + `runMetric` for the expected and the actual
  form and compares canonical results:
  - count: rows and distinct
  - groups: label → rows map
  - list: total + set of first-page rows
  - record: card titles + fields
- Report header:
  - config path (absolute) and its existence
  - chat model + digest, embed model + digest
  - Ollama base URL
  - git SHA + dirty flag
  - Node version
  - hash of each case file and the held-out set id
  - date and the `now` used for periods
- **New held-out set** `tests/cases/heldout-live-<date>.json`:
  - Questions come from `logs/chats/**` after the form architecture went live. (The logs present today are from the
    old planner architecture: one 2026-12-03 file set, `model=qwen3:8b`, see Q4.)
  - Deduplicated, PII-checked, about 60 questions stratified by path (metric / filtered / record / follow-up /
    Hinglish).
  - Labelled with `form` + `expect` by a person (Q4), then **frozen**: the file records its SHA-256, and a unit test
    fails if it changes.
- `tests/cases/heldout.json` is renamed `paraphrase-2026-12-01.json` and reported as its own bucket ("old held-out,
  contaminated"). It may become an example source in Phase C (Q11).
- Data: correct the qa1202-04 key; change the tms-21 expected form (decisions 4 and 5).

**Type and catalog changes.** Case files get an optional `split: 'heldout'` at file level (`"split": "heldout"`). The
loader enforces it in C.

```ts
interface CallTiming { stage: string; promptTokens: number; promptMs: number; outTokens: number; outMs: number }
interface CaseOutcome { id: string; exact: boolean; sameAnswer: boolean | 'n/a'; outcome: 'ok'|'refused'|'clarify'|'error'; wrong: string[] }
```

**Deleted.** The duplicated understand/verify/repair loop in `tests/forms.ts:43-51`.

**Tests added**
- `tests/form-compare.test.ts`:
  - `last_month` ≡ `2026-11` when `now` is 2026-12-03
  - `this_month` ≡ `2026-12`
  - `ne` ≠ `eq`
  - `sortBy` / `limit` differences are reported
  - glued URL text is ignored
- `tests/config.test.ts`: a missing file throws.
- `tests/heldout-frozen.test.ts`: the hash matches.

**Audit cases.** False misses core-20, core-23 and ho-32 become exact or same answer. qa1202-28 and tms-21 become same
answer. qa1202-04 gets the corrected key. Production effects (RR rows in the case table) now appear as "refused"
instead of being hidden.

**Score to watch.** None is expected to *improve* in this phase. The output is the **baseline**: all scores, per
bucket, for the target model, recorded in `docs/baseline-<date>.md` with the report path. Run it twice to confirm
determinism at temperature 0.

**Risks**
- The same-answer comparison needs the database, and records evolve. Run both forms in the same process, one right
  after the other.
- The held-out set may be small if the live logs are thin (Q4).

**Rollback.** These are test and runner changes only. `understandQuestion` is a pure extraction, so `ask()`
behaviour is unchanged. The config-missing error can be reverted alone.

**Status (2026-12-03): code done, baseline not recorded.**
- Done:
  - `understandQuestion` / `answerChecked` in `ask.ts`
  - Ollama call timings and model digests (`llm.ts`)
  - the config file is required
  - the rewritten runner (header, outcomes, same answer, latency; text + JSON report)
  - `form-compare.ts` (resolved periods, `op`, `sortBy`, `limit`, stored site keys) and `result-compare.ts`
  - file-level `split`, with `heldout.json` renamed to `paraphrase-2026-12-01.json` (`"split": "paraphrase"`)
  - `tests/frozen-cases.json` plus its test (empty until the new held-out file exists)
  - the qa1202-04 and tms-21 data fixes
- Added beyond the plan: a case may list `alsoAccept` forms. Run against the database, tms-21's
  `developer_summary` form returns 106 domains with `rdCompleted: 13` as one measure, while the page form returns
  13. So by result the two forms are **not** the same answer. Decision 5 is therefore recorded as data (an explicit
  accepted alternative), not by loosening the result comparison for every case.
- Gates run: typecheck, `npm test` (199/199), `test:answers` (178/178).
- Blocked:
  - `test:forms` and the baseline: Ollama on this machine has no models installed (Q1).
  - The new held-out set (Q4).

---

### Phase B: remove enum-word hints (R0)

**Goal.** Hints contain only entities found from refs: codes, people and URLs. Nothing tells the model to use an
enum value. Then re-measure before continuing, because this changes what the model writes.

**Files**
- `src/understand/hints.ts`: delete `EnumHint`, `enumsIn` (:16-45) and the `values` line (:66). Remove `dates` from
  `Hints` (:57, :65).
- `src/understand/verify.ts`: delete the enum part (:248-257) and the dates part (:245-247) of `checkHintsUsed`.
- `src/understand/understand.ts:65`: drop "date … or enum value" from the hints sentence.
- `src/metrics/dimensions.ts:69` (data commit): `web: ['web']`. "website(s)" names the counted object.

**Type and catalog changes.** `Hints = { codes; sites; people }`.

**Deleted.** As above. Also `tests/verify.test.ts:173` ("recognises enum values from catalog synonyms in hints").

**Tests added.** A unit test that `describeHints` never prints anything other than codes, people and websites.

**Audit cases (expected).** The R0-driven misses:
- platform=web: core-05, ho-06, ho-24, ho-43, ho-51
- role=QA: ho-10, ho-11, ho-12, ho-13, qa1202-15, tms-06, tms-07, tms-08, tms-27
- others: core-37 (taskType=Dashboard), ho-39 ("a team"), core-25 / ho-52 / ho-57 / qa1202-30 (the "ops" hint),
  and role=Developer in qa1202-04

**Score to watch.** Form exact and silent wrong against the A baseline, per bucket. **Also watch cases that passed
because of a hint.** Real enum filters such as "dev side issue" → reopenReason, "app domains" (core-26, core-27) and
"in discussion" may get worse until C adds examples. Decide go/no-go on the *net* silent-wrong change.

**Risks.** The model may miss real enum filters. Phase C examples are the intended remedy. Accept a temporary dip in
form exact only if silent wrong does not go up.

**Rollback.** Revert the code commit and the data commit separately (both are small).

---

### Phase C: examples instead of rules + schema per metric

**Goal.** Replace the prompt rules with retrieved labelled examples. Make wrong-collection fields impossible by
construction with a two-stage form: Stage 1 chooses the metric, Stage 2 fills a schema built from that metric only.

**Files (new)**
- `src/understand/examples.ts`: load the example bank (§5), embed it, store vectors in `data/examples.index.json`,
  `similarExamples(question, k, excludeIds)`.
- `src/understand/candidates.ts`: metric shortlist by embedding. Score = max(similarity to the metric text
  `label — description — aliases`, best similarity to the metric's example questions). Pages are shortlisted the
  same way.
- `src/understand/choose.ts`: Stage 1 prompt and schema.
- `src/understand/fill.ts`: Stage 2 prompt and schema, built per metric.

**Files (changed)**
- `understand.ts`:
  - The rules :60-71 and examples :73-88 are deleted.
  - Kept: what the form is, "quote the words that justify each value", "leave out what isn't asked", and today's
    date.
  - Becomes the orchestrator: Stage 1 → (Stage 2) → form.
- `form.ts`: `stage1JsonSchema(candidates, pages, hasPrevious)` and `metricJsonSchema(metric, entities, values)`.
  The global `formJsonSchema` is kept until D finishes, behind `understand.stages: 1`.
- `shortlist.ts`: deleted once `candidates.ts` is used.
- `src/llm.ts`: unchanged (`embed` already exists, `llm.ts:69`).
- `config.ts`:
  - `understand.stages: 1 | 2` (default 2)
  - `understand.examplesK` (default 5)
  - `understand.shortlistK` (default 8)
  - `understand.skipFill: boolean` (default false; see §4)

**Stage 1 schema (sketch)**
```jsonc
{ "intent": {"enum": ["metric","record","search","clarify","unsupported"]},
  "metric": {"enum": ["", /* shortlisted ids only */]}, "metricQuote": {"type":"string"},
  "page":   {"enum": ["", /* page ids */]},               "pageQuote":   {"type":"string"},
  "mode":   {"enum": ["new","modify"]},                  // property present only when a previous form exists (Phase F)
  "clarification": {"type":"string"}, "options": {"type":"array","items":{"type":"string"}} }
```
Stage 1 prompt:
- a static system part (cacheable)
- the shortlist with label, description and up to 6 aliases
- the pages
- k examples, each shown as question → `{intent, metric, page}`
- the question, with `[URL1]` placeholders and entity spans marked

**Stage 2 schema (sketch, built for metric `m`)**: filters are an *object keyed by field*, so every field has its
own value type **without `anyOf`**:
```jsonc
{ "filters": { "type":"object", "properties": {
    "<field of m>": { "type":"object", "properties": {
        "op":     {"enum": [/* ops valid for the dim kind */]},
        "values": {"type":"array","items": /* enum: fixed values | refs distinct (≤150) | found entity spans | ["yes","no"]; number for numbers */},
        "quote":  {"type":"string"} } } } },
  "page":       /* present only for domain metrics */,
  "groupBy":    {"enum": ["", /* keys of dimsOf(m) */]}, "groupByExtra": {"items":{"enum":[/* same */]}}, "groupByQuote": {},
  "timeBucket": {}, "aggregates": {/* field enum: number dims of m */}, "having": {/* metric enum: count|rate|m.measures */},
  "dateField":  {"enum": ["", /* keys of datesOf(m) */]}, "period": {}, "from": {}, "to": {}, "periodQuote": {},
  "show": {}, "sortBy": {}, "limit": {} }
```
- A user dimension's value enum is the **typed spans** of the people found in the question ("Ajay", "Ajay Chauhan").
  If nobody was found, no user-kind field appears in the schema at all, so the model cannot name a person nobody
  named.
- Task dimensions work the same way with the codes found.
- Code converts this object back into today's `Form`, so `checkForm`, `build.ts` and the metric pipelines do not
  change.

**One-call alternative, evaluated.** A single schema with `anyOf` over the metrics, using `metric: {const: id}` as the
discriminator.
- Ollama turns the JSON schema into a llama.cpp grammar, which accepts `anyOf`, so it is technically possible. This
  must be confirmed with a spike on the target Ollama version.
- Against it:
  1. A grammar over 64 metrics × ~35 fields × value enums is very large, which slows constrained sampling. Large
     grammars have been a source of Ollama failures.
  2. The prompt must still describe every metric's fields, so the prompt does not shrink.
  3. The model commits to a branch at the `metric` token with no metric-specific context in the prompt, which is
     exactly the failure mode of item 6 (`domainEscalationCount`).
- A middle option, a union over only the **top-k shortlist**, fixes (1) but not (2) or (3).
- **Recommendation: two stages.** Keep `understand.stages: 1` (today's single call) as the measured comparison and
  rollback until the end of Phase D. Run the top-k union spike only if the two-stage latency on the target machine
  exceeds the budget in §4.

**Type and catalog changes**
```ts
interface Dimension { /* … */ aliases?: readonly string[] }   // words naming the field: "developer", "dev", "who" (data; values filled in D/G)
// dimensions.ts: domainEscalationCount → escalationCount (data commit; update case files that reference it)
interface Example { id: string; q: string; form: Partial<Form>; previous?: { q: string; form: Partial<Form> }; source: string }
```

**Deleted.**
- `understand.ts:60-71` and `:73-88`
- `shortlist.ts` (whole file)
- `verify.ts:110-112` (page on a non-domain metric)
- `tests/build.test.ts:50-70` (substring shortlist tests), replaced by recall@k

**Tests added**
- `tests/examples.test.ts`, using a deterministic fake embedder so no Ollama is needed:
  - held-out files never enter the bank
  - leave-one-out excludes the asked case
  - masking replaces entity spans
  - the index rebuilds when the embed model or a case hash changes
- `tests/schema.test.ts`, for every metric:
  - the Stage 2 schema has exactly the `dimsOf(m)` fields and `datesOf(m)` date fields
  - `page` exists only when `collection === 'domains'`
  - bool values are `yes|no`
  - a user field is absent when no person was found
  - round trip: Stage 2 object → `Form` → `checkForm` raises no field error
- `npm run test:recall` (needs Ollama embeddings, no chat model): metric recall@k on all labelled cases.

**Audit cases**
- Wrong-collection fields are impossible: ho-10…13, ho-14, ho-15, qa1202-15, qa1202-30, tms-06/07/08, tms-15,
  tms-21, tms-27, ho-50 (developer on tasks), qa1202-04 (`domainEscalationCount` on tasks)
- From examples: core-16 and ho-40 (`active=yes`), ho-44, tms-18, tms-19 (person field; D6 makes these certain),
  core-02/03/24/30, live1203-09, ho-02 (list; E makes them non-failures), ho-53 and qa1202-05 (intent)

**Score to watch**
- silent wrong (must go down)
- form exact
- recall@k (target ≥ 98% at k = 8; a miss caps the Stage 1 choice)
- latency: calls per question, p50 / p90

**Risks**
- Shortlist recall: if the right metric isn't in the top k, Stage 1 can't pick it. Mitigation: recall@k is measured
  offline, and k is a config value.
- The examples dominate: the model copies an example's slots, which is the same failure as the old hand-written
  examples (ho-50). Mitigation: k ≥ 4 diverse examples, entity spans masked, and the round-trip check in E.
- Latency of the second call (§4).
- The bank is small for rare metrics. Mitigation: every metric gets at least 2 examples (a lint test in
  `catalog.test.ts`).

**Rollback.** `understand.stages: 1` restores today's path (kept until the end of D). The rename and alias data
changes are their own commit.

---

### Phase D: checks derived from the catalog

Done as sub-steps D1–D6, each its own commit, each re-measured. New code: `src/understand/evidence.ts`,
`entities.ts`, `implies.ts` and `dates.ts`. `verify.ts` becomes an ordered list of these general stages.

**D1. Evidence matcher (quote must match the value)**
- Tokenizer: lower case, letters, digits and `&`. Hyphenated and joined forms are equal: "re-opened" ≡ "reopened",
  compared by also testing adjacent tokens joined.
- Word match:
  - words of 4 letters or fewer must match exactly
  - 5–7 letters: Damerau-Levenshtein ≤ 1
  - 8 or more letters: Damerau-Levenshtein ≤ 2
  This fixes ho-22 "fisible" and keeps "lost" ≠ "list".
- Phrase match: the phrase's words appear in order in the question, with at most one other word between
  consecutive phrase words. This covers "tasks are completed" ⇒ "tasks completed".
- **Value vocabulary**, all of it data:

  | Slot | Vocabulary |
  |---|---|
  | metric | label + aliases + `metricQuote`s of its examples |
  | page | aliases + example `pageQuote`s |
  | enum value | the value + its synonyms + example quotes for that value |
  | groupBy | `Dimension.label` + `aliases` + example `groupByQuote`s |
  | bool | field label + aliases |
  | number | the quote contains a number *n* and the value is *n*, *n*+1 or *n*−1 (op `gt`/`gte` shifts) |
  | dateField | `DateField.label` + `aliases` |

- **Rule:** a slot is kept when some vocabulary phrase of *its chosen value* matches inside the question. The matched
  words are the slot's **evidence span**. The model's quote is only used to choose between matches.
- Applies to: metric (fixes core-28), page, filters, groupBy and dateField. "under" ≠ "under development", "tasks"
  ≠ "task page", "inside" ≠ any groupBy.

**D2. Entities from real values; URL placeholders; records**
- Codes: an index of normalised stored codes (`rd655` → `RD-655`). Question tokens and token pairs are looked up in
  it. No pattern.
- People: question tokens matched against refs name tokens (D1 word match). A token that is also catalog vocabulary
  counts only next to another name token.
- URLs: each whitespace token is parsed with `new URL(t)`, or `new URL('http://' + t)` for bare hosts, and accepted
  only when the hostname is a stored site host. The longest stored site key that prefixes host + path is chosen.
  Glued text like "--give" is ignored because it isn't part of any stored key.
- Each URL becomes `[URL1]` before any model call. The model writes `[URL1]` as the record key or filter value, and
  code substitutes the stored site back.
- Records:
  - each record key must resolve: code → task, `[URLn]` → site, person span → refs person, POC → code,
    annotation → stored `domainName`
  - unresolvable records are dropped (logged as a fix) when at least one valid record remains
  - otherwise a **fixable** `FormProblem` (records become fixable in `ask.ts:156`)
  - `*` and role words ("Developer") resolve to nothing, so they are dropped. No special case is needed.
- "Every found entity is used" stays (`verify.ts:219-242`, reworked) as a general check.

**D3. Evidence used once (+ `implies` data)**
- Slots are processed in order: entities/records → page → metric → filters → groupBy → dateField/period. Each one
  consumes its evidence span.
- A later slot whose only evidence overlaps an earlier span is dropped, **unless the catalog declares the
  implication**. Fixes:
  - "ops" inside OPS-275 (core-25, ho-57)
  - "a team" inside "lead a team" (ho-39)
  - "r&d" inside the page quote (page1203-04, page1203-05)
  - "qa" inside the metric quote
- Catalog data:
```ts
interface Alias { text: string; implies?: { field: string; value: string; op?: FilterOp }[] }  // aliases may be string | Alias
// people: { text: 'developers', implies: [{ field: 'role', value: 'Developer' }] }, 'qa people' ⇒ role=QA, 'team leads' ⇒ role=TL
// a page alias may imply a metric: 'total r&d domains' ⇒ metric total
```
- When a used alias carries `implies`, the implied filter is added by code if the model omitted it, and allowed if
  the model wrote it. This protects core-15, core-16 and ho-40.

**D4. Redundant filters from `$match`**
- `implies.ts` reads the leading `$match` stages of the page and the metric (before any `$unwind`, `$addFields`,
  `$lookup` or `$group`; `$expr` is treated as "unknown").
- It builds a constraint per path: `eq` / `$in` / `$nin` / `$ne` / `$gt…` / `$or` as a disjunction.
- For each filter (dimension path, op, values), and for the page as a whole:
  - **implied** → drop it, logged as a fix:
    - `department=R&D` on `kpi_submitted` (tms-22)
    - `feasible=yes` on `no_sales_outcome` (tms-13)
    - `status=submitted` on `submitted`
    - page `rnd` on `in_rnd`, because `status:'in-R&D'` satisfies a disjunct of `RND_PAGE_MATCH` (core-06, ho-08,
      tms-05, page1203-01)
  - **contradicts** (e.g. `status=On-Hold` on `terminated`) → fixable `FormProblem` that names the metric's rule.
    See Q8.
  - undecidable → kept
- Replaces `rndAsPage` and the status-only rule. **No pipeline changes:** the analysis only reads `stages`.

**D5. Snapshot vs event; date parser**
```ts
interface Metric { /* … */ kind: 'snapshot' | 'event';
  defaultDate?: string;   // event metrics only
  eventDate?: string;     // snapshot metrics: the date the state was entered (submitted→completed, on_hold→onHold, reopened→reopened, project_posted→posted)
}
interface DateField { /* … */ aliases?: readonly string[] }   // completed: ['completed','submitted','delivered','finished'] …
const PERIOD_TOKENS: Record<string, { aliases: readonly string[] }>  // catalog data: last_month: ['last month','previous month','pichle mahine'] …
```
- The period quote goes through the parser:
  1. chrono-node (absolute dates and ranges: "between 29 Nov and 2 Dec", "October 2026"; reference = `now` in the
     configured timezone, Q10)
  2. otherwise the `PERIOD_TOKENS` aliases (D1 matcher)
- "Real range" means a result with at least day precision and no certain time of day, so "now" is rejected.
- The model's token or from/to is only used when it agrees with the parse. When they disagree, the parse wins (logged
  as a fix). This **fixes `verify.ts:171`** and qa1202-01: both dates come from one parse.
- **Event** metric: the period is kept if it parses. dateField is the default unless one is named and supported by
  D1 evidence.
- **Snapshot** metric: the period is kept only if (a) it parses and (b) a dateField is named with D1 evidence. The
  dateField's evidence may overlap the metric's span only when it is the metric's `eventDate` (declared data; e.g.
  "submitted last month" → dateField `completed`).
- Otherwise the period is dropped **with a note in the answer**: "On-Hold is a current count; 'today' was not
  applied". "Right now" and "abhi" never parse, so they drop with no word list.
- Proposed `kind` for each metric (to be confirmed, Q3):

  | kind | Metrics |
  |---|---|
  | snapshot | all status cards, `open`, `currently_delayed`, `reopened`, `escalated`, `feasible`, `not_feasible`, `partially_feasible`, `no_sales_outcome`, `project_posted`, `pending_post_to_client`, `unassigned_dev`, `unassigned_tl`, `pending_tl_approval`, `pending_manager_approval`, `tasks_not_completed`, `open_escalations`, `people` |
  | event | `total`, `tasks`, `tasks_completed`, `submitted_delayed`, `submitted_on_time`, `completed_after_target`, `ever_reopened`, `all_escalations`, `resolved_escalations`, every report / QA / operations metric, `developer_work_time` |
  | to confirm | `qa_skipped`, `extended_target_date`, `domain_rejections` |

- **core-22.** "Completed domains" = `submitted` (snapshot, mirrors the Completed card). "Completed last month" is
  `submitted` + dateField `completed` (its `eventDate`). The case's current `expect` (`total` + completed date, any
  status) is different. Q2 decides which; whichever is chosen goes into the example and the expected form.

**D6. Person field (defaultPerson)**
```ts
const DEFAULT_PERSON: Partial<Record<Collection, string>> = { domains: 'developer', qadatas: /* Q3 */ 'qaPerson' }; // catalog data
// Dimension.aliases for person fields: tl ['tl','team lead'], assignedBy ['assigned by','created by'], postedBy ['posted by'],
// reopenedBy ['reopened by'], reportsTo ['reports to','manager'] (users only — decision 2) …
```
A person filter keeps a non-default field only if the question words around the name (excluding the name span) match
that field's vocabulary (D1). Otherwise the filter moves to the collection's `defaultPerson`, logged as a fix. Fixes
ho-44, tms-18, tms-19 (and ho-41 with the alias).

**Deleted (end of D).**
- The `verify.ts` items listed in §2
- `refs.codesIn` / `urlsIn` regexes
- `periods.datesIn`
- `check.ts` YES/NO regexes
- the legacy single-call path (`understand.stages: 1`, the global `formJsonSchema`), once D's scores are at or above
  C's

**Tests added**
- `evidence.test.ts`:
  - DL thresholds: "terminatd" ✓, "delivred" ✓, "fisible" ✓, "lost"/"list" ✗, "open"/"oven" ✗
  - "re-opened" ≡ "reopened"
  - non-contiguous phrases
  - "under" ✗ under_development
  - "a team" ✗ "qa team"
- `entities.test.ts` (fake refs):
  - glued URL
  - bare host
  - "OPS-275" vs "ops"
  - partial name → `ClarifyError`
  - `*` record dropped
  - a valid card is kept next to junk
- `implies.test.ts`: every pair in D4 above, plus "undecidable → keep"
- `dates.test.ts`: "between 29 Nov 2026 and 2 Dec 2026", "right now" ✗, "abhi" ✗, "pichle mahine", "October 2026",
  "today" on a snapshot metric dropped with a note
- `catalog.test.ts` (lint, no database):
  - aliases are unique across metrics and pages unless declared
  - every `implies` names a real field and value
  - every metric has a `kind`; snapshot ⇒ no `defaultDate`; `eventDate` ∈ `datesOf`
  - `DEFAULT_PERSON` fields exist
  - every metric has ≥ 2 examples
- The tests in `verify.test.ts` that encode removed rules (:187-212, :221-235) are rewritten as **form cases** (data),
  not as unit tests.

**Audit cases**

| Sub-step | Cases |
|---|---|
| D1 | tms-23, ho-52, ho-25, page1203-03, tms-24, ho-20, core-39, tms-15, qa1202-02/07/09/17, live1203-02, tms-01, tms-04, ho-04, core-37, core-28, ho-03, ho-09, ho-22 |
| D2 | ho-59, qa1202-22, qa1202-29, qa1202-05, live1203-08, qa1202-04 |
| D3 | core-25, ho-39, ho-57, page1203-04, page1203-05 |
| D4 | core-06, ho-08, tms-05, page1203-01, tms-13; helps tms-22 |
| D5 | ho-05, ho-16, tms-25, qa1202-01; part of ho-18 and ho-20 |
| D6 | ho-44, tms-18, tms-19, ho-41 |

**Score to watch.** Silent wrong (the main target), refused (D1 and D2 may drop slots → more repairs), form exact.

**Risks**
- D1 over-drops when the vocabulary is thin (Hinglish paraphrases). The fix is examples and aliases (data), but
  "refused" may rise first. Watch it per sub-step.
- The chrono-node dependency (Q5) and timezone (Q10).
- D4 only understands simple `$match` shapes. Anything else stays "kept", which is the same as today.

**Rollback.** Each sub-step is one commit and can be reverted alone. Data changes are separate commits.

---

### Phase E: answer design + round-trip check

**Goal.** List vs count and sort direction stop being failures. A final structured check catches forms that add or
drop something the user asked for.

**E1. Count + rows.**
- `run.ts` (count path): also runs the existing list pipeline (`buildPipeline({...q, show:'list'})`, already used at
  `run.ts:91-92`) capped at `answer.previewRows` (default 10, Q6), in parallel with the count.
- `answer.ts`: the count line, then "First 10 of 219", the table, and a "show all" action.
- Server: `POST /api/rows` re-runs the session's last `MetricQuery` with `show:'list'` up to the existing cap.
  `public/app.js` adds the button.
- **No pipeline definitions change.** `perPageCounts` does not fetch rows.

**E2. Grouped answers.**
- The full sorted table, up to `answer.maxGroups` (default 50, with "show all" beyond that).
- The summary line names **both** the largest and the smallest group, replacing `answer.ts:136-137`.
- `limit` is honoured only when its quote contains a number (D1 number rule). `sortBy` only orders the table.

**E3. Round-trip check**
- New `src/understand/roundtrip.ts`. Input: the question (and the previous question in modify mode) and the
  "Understood" sentence rendered by code (`understoodLine`, `answer.ts:55`).
- Schema: `{ extra: [{slot: enum(<slot ids of this form>), why}], missing: [{words: string}] }`. Slot ids come from
  the form itself (`filter:developer`, `period`, `groupBy`, `page`…), so the model can only name real slots.
- **extra** → code removes that slot, re-checks and logs it (no model call).
- **missing** → one repair call that names the missing words. If it is still missing, the answer gets a note.
  Production behaviour: Q7.
- Config `roundTrip: 'off' | 'on'`. It is skipped when the form has only intent + metric (+ page). Optionally the
  database run proceeds in parallel and is discarded if the form changes (`roundTrip.speculative`).
- The model never sees numbers. Numbers come only from code.

**Tests added**
- `answer.test.ts`: count + preview block, grouped highlight both ends, the "show all" payload
- `roundtrip.test.ts` with a fake model: an extra slot is removed; the schema enum equals the form's slots; it is
  skipped for intent + metric
- Runner: `show` and `sortBy` are still reported in **form exact**, but the **same answer** compare treats count ≡
  list (same total) and asc ≡ desc (same group map)

**Audit cases.**
- Become same answer: core-02, core-03, core-24, core-30, live1203-09, ho-02, ho-18 (show), ho-50 (sort)
- The round-trip is the safety net for the rest (e.g. ho-26, ho-17 if still wrong after G)

**Score to watch.** Same answer, silent wrong, and latency for filtered questions (the round-trip adds a call).

**Risks**
- Round-trip false positives remove correct slots. Mitigation: start with "extra → note only" in shadow mode for one
  measurement and turn on removal only if silent wrong goes down.
- Preview rows add database load: one capped aggregate, run in parallel.

**Rollback.** `answer.previewRows: 0` and `roundTrip: 'off'` restore today's behaviour. UI changes are their own
commit.

---

### Phase F: follow-up handling

**Goal.** No cue-word regex. The model decides `new | modify` with the previous form in view. Code merges the forms
and shows the user what was carried over.

**Files**
- `choose.ts`: the `mode` property exists only when `previous` exists.
- `fill.ts`: in modify mode the schema is `{ set: <Stage 2 slots>, clear: [enum(<slot ids present in the previous
  form>)] }`.
- `verify.ts` → `merge.ts`: `result = previous − clear + set`. Carried slots need no new evidence. Set slots need
  evidence from the **current** question only. Metric and page may be carried.
- `answer.ts`: "Understood: … (kept from your last question: R&D page, Developer Ajay Chauhan)".
- `ask.ts:131-132`: `groundOf` uses carried slots only.
- `sessions.ts` / `repl.ts`: unchanged (they already store `previous`).

**Deleted.** `verify.ts:52-56` (`SUBJECT_WORDS`, `FOLLOW_UP_WORDS`, `isFollowUp`), `:81-83`, `:118-122`; the
`quoteIn(previousQuestion)` fallback; `understand.ts:71`.

**Type changes.** `FileCase.previous?: { q: string; form: Partial<Form> }`. Follow-up examples carry `previous`. The
example retrieval embeds `previous.q + ' → ' + q` for these examples.

**Tests added**
- `tests/cases/followups.json`, at least 30 pairs: "and for Ajay?", "what about last month", "list them", "how many
  are terminated" after an R&D page question, and a **new** question after an old one
- `merge.test.ts`: clear/set semantics, carried slots shown, `new` ignores the previous form
- The port of `verify.test.ts:121-143` and `:221-235` as cases

**Audit cases.** None (the audit run had no follow-ups). Protects the current follow-up behaviour.

**Score to watch.** Form exact and same answer on the follow-up bucket. Mode accuracy.

**Risks.** The model says `modify` for a new question and carries a stale filter. Mitigation: the carried slots are
shown in the answer, and the round-trip sees both questions.

**Rollback.** One commit. The previous form is still passed, so reverting restores the regex path.

---

### Phase G: catalog review (audit item 14), as data only

**Goal.** Fix the real metric-choice errors with aliases and examples, with no code.

- Data changes (each one also gets an example case):
  - `qa_pending` += "awaiting qa"
  - `qa_reject` += "rejected by qa"
  - `ever_reopened` += "at any point"
  - `currently_delayed` += "past their deadline", "deadline passed"
  - `no_sales_outcome` += "awaiting a sales outcome"
  - `feasible` + salesOutcome=Lost example for "deals did we not win" (ho-26) and "projects did we lose" (tms-15)
  - `total` += "domains", "websites" (tms-23, ho-50)
  - groupBy `developer` aliases += "who", "kaunse developer"
  - `reportsTo` += "manager" (decision 2)
- core-22 and tms-22: expected forms updated per Q2 and Q12.
- `catalog.test.ts` alias uniqueness catches collisions ("domains" must not be on two metrics).

**Audit cases.** ho-14, ho-15, ho-17, ho-18, ho-25, ho-26, tms-15, tms-23, ho-50, core-22, ho-41.

**Score to watch.** Form exact on tuned; **new held-out** (the honest one). Silent wrong.

**Risks.** Broad aliases ("domains") make shortlist candidates collide. Mitigation: the evidence-once and
longest-match rules in D1, plus the lint test.

**Rollback.** Revert data commits one by one.

---

## 4. Latency budget

**Calls per question, by path** (embedding: 1 call of about 20–60 ms per question, all paths)

| Path | Today | Phase 2 | Configurable |
|---|---|---|---|
| Simple metric ("how many on hold") | 1 (+1 repair) | S1 + S2 = 2. **1** with `skipFill`. RT skipped. | `understand.skipFill`, `roundTrip` |
| Filtered metric (person, period, groupBy) | 1 (+1) | S1 + S2 + RT = 3 (+1 repair) | `roundTrip`, `repair` |
| Record (code / URL / person found) | 1 (+1) | S1 = 1 (records come from entities, so S2 is skipped) | – |
| Follow-up | 1 (+1) | S1 + S2(modify) + RT = 3 | `roundTrip` |
| Worst case | 2 | S1 + S2 + RT + repair S2 = 4 | `repair: 0 \| 1` |

`skipFill` is a general rule: Stage 2 is skipped when no unconsumed question span matches any vocabulary of the
chosen metric's fields, values, dates, periods or found entities (all data), and no number remains. It is **off until
measured**, then on if same answer doesn't drop.

**Token estimates per call**

| Call | Prompt tokens | Output tokens |
|---|---|---|
| Today | 5.2k system (measured: 18,895 chars; cached prefix after the first call) + ~250 variable | ~100 |
| S1 | ~600 static (cacheable) + ~750 variable (8 candidates, 5 examples, question) | ~25 |
| S2 | ~400 static + ~1,300 variable (the metric's fields, 5 full examples) | ~40 simple, ~120 filtered |
| RT | ~250 | ~30 |

**Estimated time per call.** These are rough estimates for Q4 quantisations. **They are replaced by measured
numbers in the Phase A baseline**, because the runner records Ollama's `prompt_eval_*` / `eval_*` per call.

| Machine profile | Prefill / decode | Today (cached) | S1 | S2 simple / filtered | RT |
|---|---|---|---|---|---|
| P1: qwen3:8b, 24 GB NVIDIA GPU | ~2,500 / ~90 tok/s | ~1.3 s | ~0.6 s | ~1.0 / ~1.9 s | ~0.45 s |
| P2: qwen3:8b, Apple M-series Pro | ~450 / ~30 | ~3.9 s | ~2.5 s | ~4.2 / ~6.9 s | ~1.6 s |
| P3: 31B Gemma, Apple M-series Max | ~120 / ~10 | ~12 s | ~8.8 s | ~15 / ~23 s | ~5 s |

**Total per path** (model time only; the database adds about 0.1–1 s)

| Path | P1 | P2 | P3 |
|---|---|---|---|
| Simple, `skipFill` on | ~0.7 s | ~2.6 s | ~9 s |
| Simple, `skipFill` off | ~1.7 s | ~6.8 s | ~24 s |
| Filtered | ~3.0 s | ~11 s | ~37 s |
| Record | ~0.7 s | ~2.6 s | ~9 s |
| Follow-up | ~2.4 s | ~9 s | ~30 s |

**Budget proposal.** p90 ≤ 2× today's p90 on the target machine for the filtered path. If it is exceeded:

1. turn on `skipFill`
2. put the static parts first, so Ollama's prefix cache covers them
3. lower `examplesK` / `shortlistK`
4. `roundTrip.speculative`
5. the top-k union spike (Phase C)

P3-class machines likely need 1–4. Q1 decides which column is binding.

---

## 5. Example-bank design

- **Storage: the case files are the bank** (`tests/cases/*.json`, every case with a `form`). There is one source of
  truth: a labelled case is both a test and an example. Optional `tests/cases/examples-*.json` hold examples that
  have no `expect`, for vocabulary only.
- **Held-out exclusion is structural:**
  - files with `"split": "heldout"` are never loaded by `examples.ts` (the loader filters by that field, not by file
    name)
  - a unit test asserts that no held-out id is in the index
  - the frozen held-out file is hash-checked (Phase A)
- **Leave-one-out.** When the runner evaluates case X, X is excluded from its own examples. Without this the tuned
  score would be trivially high. The runner also reports the share of cases whose nearest example has the same
  expected form (a contamination indicator).
- **Embedding.** The configured `embedModel` (`nomic-embed-text`, `search_document:` / `search_query:` prefixes
  already in `llm.ts:71`). The text embedded is the question with entity spans masked (`[PERSON]`, `[CODE]`,
  `[URL]`), so retrieval matches structure, not names. Follow-up examples embed `previous.q → q`.
- **Index.** `data/examples.index.json` (gitignored), `{ embedModel, entries: [{ id, hash(q + form), vector }] }`.
  Only changed entries are re-embedded. It is rebuilt at startup, by `npm run reindex`, and lazily when a case file's
  mtime changes. Search reuses the packed-vector dot product from `rag/store.ts`.
- **In the prompt.** Examples are shown with their real values (not masked). S1 shows `q → {intent, metric, page,
  mode}`, S2 shows `q → full form`. Each example's slot quotes become **vocabulary** for D1. This is how an example
  also teaches the checks ("who" → groupBy developer).
- **Failure-to-example workflow (the new way to fix things):**
  1. Take the failing question from the chat log or a QA sheet.
  2. Write the correct `form` and a plain-MongoDB `expect` into a case file.
  3. `npm run test:answers -- <id>` proves that the form gives the right number. If it doesn't, the bug is in the
     catalog or a metric, not in understanding.
  4. If the right value has no words in the catalog, add an alias or synonym (data).
  5. `npm run reindex`, then `npm run test:forms -- <id>`.
  6. Code changes only when a *mechanism* is missing, and then with a unit test and an inventory entry in this
     document.
- **Coverage lint.** Every metric has ≥ 2 examples. Every page and every enum value with synonyms has ≥ 1.

---

## 6. Regression protection

Must stay green in every phase:

- `npm test`, including the parity tests `tests/pages.test.ts` and `tests/metrics.test.ts`. **Metric pipelines and
  page stages are not modified.** D4 only reads them.
- `npm run test:answers`, the gate after every commit that touches catalog data or case forms.
- **Read-only safety.** `src/db.ts` `READ_COMMANDS` and the command monitor are unchanged. New database access is
  limited to `aggregate` (preview rows), `distinct` (value enums, through the existing `refs.values` cache) and
  `find` (refs). A unit test asserts that the new modules import no write APIs. The startup warning remains.

Audit "Regression risks" become named form cases, each tagged `regression: true` and reported as their own bucket:

| Risk | Cases that must keep passing |
|---|---|
| Evidence-once vs implied role filters | core-15, core-16, ho-40 (`people` "developers" / "qa people" ⇒ role, via `implies`) |
| Page rnd kept | ho-29, tms-16 |
| groupBy needs dimension vocabulary | the old prompt example "who has the least KPI submitted domains" → groupBy developer (as a case); ho-49 "department ke hisab se" |
| Platform without the "website" synonym | core-26 "app domains", core-27 "both app and web" |
| URL records | ho-58, live1203-07 |
| Short-word collisions | unit: "lost"/"list", "open"/"oven" (words of 4 letters or fewer exact) |
| Dropped slots visible | every drop is a `fix` in the chat log and in debug output (`SHOW_DEBUG`), never silent |
| Follow-ups | the follow-up cases from Phase F (and the ported `verify.test.ts` cases) |

---

## 7. Open questions (decisions needed; business definitions are not guessed)

1. **Model and machine.** Decision 1 still reads `<MODEL NAME>` on `<MACHINE>`. Which model (repo: `qwen3:8b`;
   history: `gemma4:31b`; the audited report: `gemma3:12b`), and on which machine, with Ollama and the model pulled?
   This sets the baseline and the binding latency column.
2. **"Completed … last month"** (core-22). "Completed domains" = `submitted` (Completed card, confirmed). For a
   period:
   - (a) `submitted` now **and** completion date in the period (the snapshot + `eventDate` design), or
   - (b) any status with a completion date in the period (the case's current `expect`)?

   Domains completed and later reopened differ between the two.
3. **Snapshot/event list (D5):**
   - Confirm the proposed `kind` per metric, including the three "to confirm".
   - The dashboard Task page has a task-assigned date filter. Should a period on a snapshot metric with **no**
     named date mean that filter (dashboard parity) instead of being dropped with a note?
   - `defaultPerson` for `qadatas`: `qaPerson` or `submittedBy`? For `tasks`: none, or `tl`?
4. **New held-out set.** The live logs in `logs/chats` predate the form architecture (old planner, `qwen3:8b`). From
   which period should the questions come? How many (proposal: 60)? Who labels `form` + `expect`? May they be read
   for PII before they are committed?
5. **Dependency.** Approve `chrono-node` (MIT) for date parsing? Are Hinglish period aliases ("pichle mahine") in the
   catalog acceptable as data?
6. **Answer design.** Preview rows N (proposal: 10), grouped table cap (50), and a "show all" button backed by a new
   `/api/rows` endpoint: OK?
7. **Round-trip in production.** Default on or off? On "missing", run one repair and then add a note, or ask the
   user?
8. **Contradictory filter** (a filter that contradicts the metric's own rule, e.g. "terminated domains that are on
   hold"): repair once and then refuse, or ask the user a clarifying question?
9. **Example masking.** Masking names and codes in the embedded text is proposed. Are real names in examples shown in
   prompts acceptable (they already appear in case files)?
10. **Timezone for periods.** Today all ranges are UTC. Should "today" / "last month" be IST?
11. **Old held-out set** (`heldout.json`, contaminated): may it become a tuned case file and an example source, or
    should it stay a separate bucket that is never used as examples?
12. **tms-22 expected form.** Confirm `kpi_submitted` + `kpiCategory=POC` as the KPI POC form.
