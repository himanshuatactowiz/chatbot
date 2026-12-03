/**
 * The only step that uses the model for a data question: it reads the question and fills the form. The output is
 * constrained to the form's JSON schema, and the metric is chosen from the catalog's ids.
 */
import type { Config } from '../config.js';
import { chatJson, type Message } from '../llm.js';
import { METRICS } from '../metrics/catalog.js';
import { DIMENSIONS } from '../metrics/dimensions.js';
import type { Dimension } from '../metrics/types.js';
import { compactForm, FormSchema, formJsonSchema, type Form } from './form.js';
import { describeHints, type Hints } from './hints.js';
import { PERIOD_HELP } from './periods.js';
import { shortlist } from './shortlist.js';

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
- record: details of specific named things: a project code, a website address, or a person (their status, region, platform, developers, TL, target date, feasibility, sample file format…). Put each in records as {kind: task|domain|user, key: the code / address / name as written}.
- search: about the written content of projects (descriptions, scope, requirements) that no metric answers.
- clarify: the question is ambiguous, or uses a word that is no metric's label or alias (e.g. "stuck", "critical", "priority", "important"). Write clarification (a short question) and options (2-4 metric labels).
- unsupported: not about TMS data, or no metric fits.

METRICS (id: label — aliases)
${catalogText()}

FILTER / GROUP-BY FIELDS (field [allowed values] or (meaning))
domain metrics: ${dimsText('domains')}
task metrics (tasks, tasks_completed, tasks_not_completed, open_escalations, resolved_escalations): ${dimsText('tasks')}
people: ${dimsText('users')}
qa_rounds, qa_records: ${dimsText('qadatas')}
${extraDimsText()}

RULES
- metric: the metric whose label or alias matches the question's words. A status word picks its own metric ("on hold" -> on_hold, "QA pass" -> qa_pass), also when other filters are added (on_hold + a developer filter). "per status" / "status wise" -> total grouped by status.
- filters: only what the question says. Copy names, codes and values as written. Never add a person or project the question does not name.
- groupBy: "per X", "X wise", "by X", "for each X", "which X has the most" -> groupBy X; "top N" -> limit N.
- show: "list", "which", "show me the …" -> list; otherwise count.
- period: one token (${PERIOD_HELP}), or from/to as YYYY-MM-DD (inclusive) for "between A and B". dateField only when the question names the date: completed, target (due), assigned, created, developerAssigned, taskAssigned; else leave it empty.
- Leave out every field the question does not ask for: no period, groupBy or filter "just in case". Never use "all" as a value.
- A follow-up ("and for Ajay?", "what about last month", "list them") keeps the previous form and changes only what the new question changes.

EXAMPLES (fields not shown are left out)
how many websites are on hold for Rahul Shah -> {"intent":"metric","metric":"on_hold","filters":[{"field":"developer","value":"Rahul Shah"}]}
open domains of TL Neha Rao per status -> {"intent":"metric","metric":"open","filters":[{"field":"tl","value":"Neha Rao"}],"groupBy":"status"}
how many projects were created in March 2026 -> {"intent":"metric","metric":"tasks","period":"2026-03","dateField":"created"}
how many domains are due between 1 jan 2026 and 10 jan 2026 -> {"intent":"metric","metric":"open","from":"2026-01-01","to":"2026-01-10","dateField":"target"}
how many developers are there -> {"intent":"metric","metric":"people","filters":[{"field":"role","value":"Developer"}]}
who reports to Neha Rao -> {"intent":"metric","metric":"people","filters":[{"field":"reportsTo","value":"Neha Rao"}],"show":"list"}
how many projects are in discussion with the client -> {"intent":"metric","metric":"feasible","filters":[{"field":"salesOutcome","value":"In discussion"}]}
what is the target date of OPS-101 -> {"intent":"record","records":[{"kind":"task","key":"OPS-101"}]}
is https://www.example.com/ feasible -> {"intent":"record","records":[{"kind":"domain","key":"https://www.example.com/"}]}
how many tasks are blocked -> {"intent":"clarify","clarification":"There is no 'blocked' status. Which one do you mean?","options":["On-Hold","Currently in delay","Pending"]}

Today is ${today}.`;
}

export interface UnderstandInput {
  question: string;
  hints: Hints;
  previous?: { question: string; form: Form } | undefined;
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
  lines.push(`Question: ${input.question}`);
  if (input.repair) lines.push(`Your form was ${JSON.stringify(compactForm(input.repair.form))} and it has a problem: ${input.repair.problem} Write the corrected form.`);
  return lines.join('\n');
}

export async function understand(cfg: Config, input: UnderstandInput, signal?: AbortSignal): Promise<Form> {
  const messages: Message[] = [
    { role: 'system', content: systemPrompt(new Date().toISOString().slice(0, 10)) },
    { role: 'user', content: userPrompt(input) },
  ];
  const raw = await chatJson(cfg, messages, formJsonSchema(), signal);
  const parsed = FormSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`The model's form did not match the schema: ${parsed.error.message.slice(0, 300)}`);
  return parsed.data;
}
