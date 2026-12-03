/**
 * Route "record": the question names specific things (a project code, a website, a person) and asks about their
 * details. The planner only names them; this module writes the queries, from the allow-list and the scanned links,
 * so every attribute question about a task ("region", "platform", "target date", "TL", "sample file format"...) gets
 * the same full card: the task's own fields AND its domains (where status, region, website, platform, developers and
 * dates live). The normal pipeline then validates, runs and renders it, and the summary answers the exact question.
 */
import type { QueryEngine } from '../analytics/engine.js';
import { PROJECTIONS } from '../db/projections.js';
import type { Plan, Query } from './spec.js';

type Entity = NonNullable<Plan['entities']>[number];

/** Fields left off a card: bookkeeping and id lists that only repeat the domains query. */
const SKIP = new Set(['domains', 'updatedAt']);
const fields = (c: keyof typeof PROJECTIONS, first: string[]): Record<string, unknown> => {
  const rest = Object.keys(PROJECTIONS[c]).filter((f) => !first.includes(f) && !SKIP.has(f) && !f.includes('.'));
  const out: Record<string, unknown> = { _id: 0 };
  for (const f of [...first, ...rest]) out[f] = 1;
  return out;
};
/** Long text is cut on the card (the full text stays available to route "rag"). */
const short = (f: string, n: number): Record<string, unknown> => ({ [f]: { $substrCP: [{ $ifNull: [`$${f}`, ''] }, 0, n] } });

const TASK_CARD = { ...fields('tasks', ['projectCode', 'title', 'department', 'taskType', 'industryType']), ...short('description', 300) };
const DOMAIN_CARD = (withTask: boolean): Record<string, unknown> => ({
  _id: 0, ...(withTask ? { taskId: 1 } : {}),
  name: 1, status: 1, Region: 1, typeOfPlatform: 1, developers: 1, assignDate: 1, targetDate: 1, completeDate: 1,
  delayedCount: 1, rejectDomainCount: 1, escalationCount: 1, terminatedReason: 1,
  // Feasibility ("is this website feasible?"): the submission's verdict, its reason and the sales result.
  'submission.feasible': 1, 'submission.partialFeasible': 1, feasibilityCategory: 1, 'submission.feasibilityCategory': 1, salesOutcome: 1,
});
const USER_CARD = { _id: 0, name: 1, role: 1, designation: 1, department: 1, reportingTo: 1, isActive: 1 };

const many = (macro: '$task' | '$user', keys: string[]): unknown => (keys.length === 1 ? { [macro]: keys[0] } : { $in: keys.map((k) => ({ [macro]: k })) });

/** At most 3 queries: tasks (+ their domains), websites, people. Throws a plain Error when nothing usable is named. */
export async function recordQueries(entities: Entity[], engine: QueryEngine): Promise<Query[]> {
  const tasks = [...new Set(entities.filter((e) => e.kind === 'task').map((e) => e.key.trim()))];
  const users = [...new Set(entities.filter((e) => e.kind === 'user').map((e) => e.key.trim()))];
  const siteNames: string[] = [];
  for (const e of entities.filter((x) => x.kind === 'domain')) {
    for (const s of await engine.findSites(e.key)) if (!siteNames.includes(s.name.trim())) siteNames.push(s.name.trim());
  }
  const label = (xs: string[]): string => xs.join(', ');
  const out: Query[] = [];
  if (tasks.length) {
    out.push({ purpose: `Details of task ${label(tasks)}`, collection: 'tasks', pipeline: [{ $match: { projectCode: many('$task', tasks) } }, { $project: TASK_CARD }] });
    out.push({ purpose: `Websites (domains) of task ${label(tasks)}: status, region, platform, developers, dates`, collection: 'domains', pipeline: [{ $match: { taskId: many('$task', tasks) } }, { $project: DOMAIN_CARD(tasks.length > 1) }] });
  }
  if (siteNames.length) {
    out.push({ purpose: `Details of website ${label(siteNames.slice(0, 3))}${siteNames.length > 3 ? ' …' : ''}`, collection: 'domains', pipeline: [{ $match: siteNames.length === 1 ? { name: siteNames[0] } : { name: { $in: siteNames.slice(0, 20) } } }, { $project: DOMAIN_CARD(true) }] });
  }
  if (users.length) {
    out.push({ purpose: `Details of ${label(users)}`, collection: 'users', pipeline: [{ $match: { _id: many('$user', users) } }, { $project: USER_CARD }] });
  }
  if (!out.length) throw new Error(entities.some((e) => e.kind === 'domain') ? 'No stored website matches that address.' : 'No task, website or person was named.');
  return out.slice(0, 3);
}
