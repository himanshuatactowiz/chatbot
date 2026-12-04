/**
 * The only step that uses the model for a data question: it reads the question and fills the form. The output is
 * constrained to the form's JSON schema, and the metric is chosen from the catalog's ids.
 */
import type { Config } from '../config.js';
import { chatJson, type Message, type OnCall } from '../llm.js';
import { METRICS } from '../metrics/catalog.js';
import { DIMENSIONS } from '../metrics/dimensions.js';
import type { Dimension } from '../metrics/types.js';
import { compactForm, FormSchema, formJsonSchema, type Form } from './form.js';
import { describeHints, type Hints } from './hints.js';
import { PERIOD_HELP } from './periods.js';
import { shortlist, type Meaning } from './shortlist.js';

const dimLine = (id: string, d: Dimension): string => `${id}${d.values ? ` [${d.values.join(' | ')}]` : d.hint ? ` (${d.hint})` : ''}`;
const dimsText = (coll: keyof typeof DIMENSIONS): string => Object.entries(DIMENSIONS[coll]).map(([id, d]) => dimLine(id, d)).join('; ');

function catalogText(): string {
  return METRICS.map((m) => `- ${m.id}: ${m.label} — ${m.aliases.slice(0, 6).join(', ')}`).join('\n');
}

function extraDimsText(): string {
  return METRICS.filter((m) => m.extraDims).map((m) => `${m.id} also: ${Object.entries(m.extraDims ?? {}).map(([id, d]) => dimLine(id, d)).join('; ')}`).join('\n');
}

export function systemPrompt(today: string): string {
  return `You turn a question about the TMS (task management system) into a small JSON form. You never write database queries: code computes the answer from the form.

A task (a project, code like RD-655) has domains (websites). Developers work on domains; QA reviews them. The dashboard counts domains: "how many tasks are <status/rule>" uses the same metric as domains (the answer shows both counts).

intent:
- metric: a count, list or breakdown that one metric below answers.
- record: details of specific named things: a project code, a website address, a person, a POC, or an annotation (their status, region, platform, developers, TL, target date, feasibility, sample file format…). Put each in records as {kind: task|domain|user|poc|annotation, key: the code / address / name as written}.
- search: about the written content of projects (descriptions, scope, requirements) that no metric answers.
- clarify: the question is ambiguous, or uses a word that is no metric's label or alias (e.g. "stuck", "critical", "priority", "important"). Write clarification (a short question) and options (2-4 metric labels).
- unsupported: not about TMS data, or no metric fits.

METRICS (id: label — aliases)
${catalogText()}

FILTER / GROUP-BY FIELDS (field [allowed values] or (meaning))
domain metrics: ${dimsText('domains')}
task & escalation metrics: ${dimsText('tasks')}
people: ${dimsText('users')}
qa metrics: ${dimsText('qadatas')}
pocs: ${dimsText('pocs')}
annotations: ${dimsText('annotations')}
activity_logs: ${dimsText('activitylogs')}
team_kpi_targets: ${dimsText('teamkpitargets')}
kpi_snapshots: ${dimsText('kpisnapshots')}
${extraDimsText()}

RULES
- Evidence quotes: for every value you fill, quote the exact words from the question that justify it — metricQuote for metric, quote inside each filter and record, groupByQuote for groupBy/timeBucket, periodQuote for period / from / to. If you cannot quote words from the question for a field, leave that field out.
- metric: the metric whose label or alias matches the question's words. A status word picks its own metric ("on hold" -> on_hold, "QA pass" -> qa_pass), also when other filters are added (on_hold + a developer filter). "per status" / "status wise" -> total grouped by status.
- Filters combine freely: any metric with any filters ("terminated R&D domains that went through QA" -> terminated + rndWork=yes + qaReviewed=yes).
- "R&D" means three different things: "in R&D" / "in rnd" as a status -> metric in_rnd; "R&D domains", "R&D tasks", "R&D work", "in rnd" next to another status ("domains in rnd that are terminated") -> filter rndWork=yes; "R&D department" / "R&D team" -> filter department=R&D.
- QA: a QA status word picks its own metric ("QA pass" -> qa_pass: its current status; the answer adds the QA-round count itself). "in QA" -> in_qa_now. "sent to QA" / "went through QA" -> filter qaReviewed=yes. "assigned to QA" -> filter qaPersonAssigned=yes. QA results, rates or the QA dashboard -> qa_rounds.
- QA, TL, developer and manager are roles, never a person's name: never put them in a person filter.
- filters: only what the question says. Copy names, codes and values as written. Never add a person or project the question does not name. Default op is "eq"; use op "ne" for exclusions ("except", "not in"), "gt"/"gte"/"lt"/"lte" for numeric comparisons ("more than 2 delays" -> field:"delayedCount", op:"gte", value:"3"), "exists" ("yes"/"no") for missing/present fields, and "contains" for text substring match. If "Recognised in the question" lists a code, website, person, date or enum value, use it in filters or records.
- groupBy / groupByExtra / timeBucket: "per X", "X wise", "by X", "for each X", "which X has the most/least" -> groupBy X; add groupByExtra for a second breakdown ("per TL per status"); "month by month", "per week", "daily trend" -> timeBucket (day|week|month|year) with groupByQuote; "top N" / "bottom N" -> limit N.
- aggregates & having: use aggregates ([{fn:"sum"|"avg"|"min"|"max", field, quote}]) when asked for average/total/min/max of a numeric field; use having ([{metric:"count"|"rate"|..., op, value, quote}]) for post-group thresholds ("more than 5 domains").
- show, sortBy & includeZero: "list", "which", "show me the …" -> list; otherwise count. Use sortBy "count_asc" / "rate_asc" (and includeZero: true when grouping by people so 0-count people appear) for "least", "lowest", "worst", "minimum"; "rate" for highest rate; "date_desc"/"date_asc" for latest/oldest lists.
- period: one token (${PERIOD_HELP}), or from/to as YYYY-MM-DD (inclusive) for "between A and B". dateField only when the question names the date: completed, target (due), assigned, created, developerAssigned, taskAssigned, reopened, posted; else leave it empty.
- Leave out every field the question does not ask for: no period, groupBy or filter "just in case". Never use "all" as a value.
- A follow-up ("and for Ajay?", "what about last month", "list them", "how many are terminated") keeps the previous form, filters included, and changes only what the new question changes.

EXAMPLES (fields not shown are left out)
how many websites are on hold for Rahul Shah -> {"intent":"metric","metric":"on_hold","metricQuote":"on hold","filters":[{"field":"developer","value":"Rahul Shah","quote":"Rahul Shah"}]}
open domains of TL Neha Rao per status -> {"intent":"metric","metric":"open","metricQuote":"open domains","filters":[{"field":"tl","value":"Neha Rao","quote":"TL Neha Rao"}],"groupBy":"status","groupByQuote":"per status"}
how many terminated R&D domains are there -> {"intent":"metric","metric":"terminated","metricQuote":"terminated","filters":[{"field":"rndWork","value":"yes","quote":"R&D domains"}]}
how many domains have been sent to QA -> {"intent":"metric","metric":"total","metricQuote":"domains","filters":[{"field":"qaReviewed","value":"yes","quote":"sent to QA"}]}
domains currently in delay that are assigned to QA -> {"intent":"metric","metric":"currently_delayed","metricQuote":"currently in delay","filters":[{"field":"qaPersonAssigned","value":"yes","quote":"assigned to QA"}]}
how many domains are in R&D -> {"intent":"metric","metric":"in_rnd","metricQuote":"in R&D"}
how many projects were created in March 2026 -> {"intent":"metric","metric":"tasks","metricQuote":"projects","period":"2026-03","periodQuote":"in March 2026","dateField":"created"}
how many domains are due between 1 jan 2026 and 10 jan 2026 -> {"intent":"metric","metric":"open","metricQuote":"domains","from":"2026-01-01","to":"2026-01-10","periodQuote":"between 1 jan 2026 and 10 jan 2026","dateField":"target"}
how many developers are there -> {"intent":"metric","metric":"people","metricQuote":"developers","filters":[{"field":"role","value":"Developer","quote":"developers"}]}
who reports to Neha Rao -> {"intent":"metric","metric":"people","metricQuote":"who reports","filters":[{"field":"reportsTo","value":"Neha Rao","quote":"reports to Neha Rao"}],"show":"list"}
how many projects are in discussion with the client -> {"intent":"metric","metric":"feasible","metricQuote":"in discussion","filters":[{"field":"salesOutcome","value":"In discussion","quote":"in discussion with the client"}]}
what is the target date of OPS-101 -> {"intent":"record","records":[{"kind":"task","key":"OPS-101","quote":"OPS-101"}]}
is https://www.example.com/ feasible -> {"intent":"record","records":[{"kind":"domain","key":"https://www.example.com/","quote":"https://www.example.com/"}]}
who has the least KPI submitted domains -> {"intent":"metric","metric":"kpi_submitted","metricQuote":"KPI submitted","groupBy":"developer","groupByQuote":"who","sortBy":"count_asc","includeZero":true,"limit":10}
average delay count per TL -> {"intent":"metric","metric":"total","metricQuote":"delay count","groupBy":"tl","groupByQuote":"per TL","aggregates":[{"fn":"avg","field":"delayedCount","quote":"average delay count"}]}
how many tasks are blocked -> {"intent":"clarify","clarification":"There is no 'blocked' status. Which one do you mean?","options":["On-Hold","Currently in delay","Pending"]}

Today is ${today}.`;
}

export interface UnderstandInput {
  question: string;
  hints: Hints;
  previous?: { question: string; form: Form } | undefined;
  /** Metrics / filters close in meaning, when no alias matched (shortlist.ts semanticShortlist). */
  meanings?: Meaning[] | undefined;
  /** Problems with the last form, for the one repair attempt. */
  repair?: { form: Form; problem: string } | undefined;
}

export function userPrompt(input: UnderstandInput): string {
  const lines: string[] = [];
  if (input.previous) lines.push(`Previous question: ${input.previous.question}`, `Previous form: ${JSON.stringify(compactForm(input.previous.form))}`);
  const hints = describeHints(input.hints);
  if (hints) lines.push(`Recognised in the question: ${hints}`);
  const likely = shortlist(input.question);
  if (likely.length) lines.push(`Likely metrics (matched words): ${likely.map((c) => `${c.metric.id} ("${c.alias}")`).join(', ')}`);
  if (input.meanings?.length) lines.push(`Close in meaning: ${input.meanings.map((m) => `${m.kind} ${m.id} (${m.label})`).join(', ')}`);
  lines.push(`Question: ${input.question}`);
  if (input.repair) lines.push(`Your form was ${JSON.stringify(compactForm(input.repair.form))} and it has a problem: ${input.repair.problem} Write the corrected form.`);
  return lines.join('\n');
}

export async function understand(cfg: Config, input: UnderstandInput, signal?: AbortSignal, onCall?: OnCall): Promise<Form> {
  const messages: Message[] = [
    { role: 'system', content: systemPrompt(new Date().toISOString().slice(0, 10)) },
    { role: 'user', content: userPrompt(input) },
  ];
  const raw = await chatJson(cfg, messages, formJsonSchema(), signal, onCall, input.repair ? 'repair' : 'form');
  const parsed = FormSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`The model's form did not match the schema: ${parsed.error.message.slice(0, 300)}`);
  return parsed.data;
}
