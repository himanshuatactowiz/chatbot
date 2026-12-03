/**
 * Dashboard pages as scopes. Each TMS dashboard page picks its own set of domains and counts them by status, so
 * "how many are terminated" is 219 on the Task page but 13 on the R&D Tasks page. A question can name a page; the
 * page's stages then run before the metric's (metrics/build.ts), so every metric, filter and grouping works inside
 * any page. Rules are copied from the dashboard backend (D:/work/ACT-TMS-Dashboard, read-only) and checked against
 * its own pipelines in tests/pages.test.ts.
 */
import type { Document } from 'mongodb';
import type { Page } from './types.js';

/** feasibleController.getRDTaskPageStats step 2. */
export const RND_PAGE_MATCH: Document = { $or: [{ '_task.taskType': 'R&D' }, { status: 'in-R&D' }, { inRDCount: { $gt: 0 } }] };
/** salesOutcomeController FEASIBLE_SUBMITTED_MATCH. */
export const FEASIBLE_MATCH: Document = { status: 'submitted', 'submission.feasible': { $in: [true, 'true'] } };
/** feasibleController.getNotFeasibleTasks (+ utils/response.js partialFeasibleMatch). */
const notFeasible = (partial: boolean): Document => ({
  status: 'submitted',
  'submission.feasible': { $nin: [true, 'true'] },
  'submission.partialFeasible': partial ? { $in: [true, 'true'] } : { $nin: [true, 'true'] },
});
export const NOT_FEASIBLE_MATCH = notFeasible(false);
export const PARTIAL_FEASIBLE_MATCH = notFeasible(true);

/** The page a question gets when it names none: every domain, as an Admin sees the Task page. */
export const WHOLE_SYSTEM = 'task';

export const PAGES: readonly Page[] = [
  {
    id: 'task', label: 'Task page (all domains)',
    aliases: ['task page', 'tasks page', 'main task page', 'whole system', 'all departments', 'overall'],
    description: 'Every domain of an existing task, R&D and Operations (Admin view).',
    source: 'backend/controllers/taskController.js getTaskPageStats',
    stages: [],
  },
  {
    id: 'rnd', label: 'R&D Tasks page', needsTask: true,
    aliases: ['r&d tasks page', 'r&d task page', 'r&d page', 'rnd page', 'r&d domains', 'rnd domains', 'total r&d domains', 'r&d tasks', 'rnd tasks', 'domains in r&d tasks', 'moved to r&d', 'went to r&d', 'r&d work', 'in r&d ever'],
    description: 'Domains of an R&D-type task, or in status in-R&D, or moved to R&D at some point (inRDCount > 0).',
    source: 'backend/controllers/feasibleController.js getRDTaskPageStats',
    stages: [{ $match: RND_PAGE_MATCH }],
  },
  {
    id: 'rnd_submitted', label: 'R&D Submitted Domains page', needsTask: true,
    aliases: ['r&d submitted domains', 'r&d submitted page', 'rnd submitted domains', 'submitted r&d domains'],
    description: 'Submitted domains of an R&D-type task or moved to R&D at some point.',
    source: 'backend/controllers/feasibleController.js getRDSubmittedDomainsByDeveloper',
    stages: [{ $match: { status: 'submitted', $or: [{ '_task.taskType': 'R&D' }, { inRDCount: { $gt: 0 } }] } }],
  },
  {
    id: 'feasible', label: 'Feasible page',
    aliases: ['feasible page', 'sales outcomes page', 'sales outcome page'],
    description: 'Submitted domains whose submission says feasible.',
    source: 'backend/controllers/salesOutcomeController.js FEASIBLE_SUBMITTED_MATCH',
    stages: [{ $match: FEASIBLE_MATCH }],
  },
  {
    id: 'not_feasible', label: 'Not Feasible page',
    aliases: ['not feasible page', 'infeasible page'],
    description: 'Submitted domains not feasible and not partially feasible.',
    source: 'backend/controllers/feasibleController.js getNotFeasibleTasks',
    stages: [{ $match: NOT_FEASIBLE_MATCH }],
  },
  {
    id: 'partial_feasible', label: 'Partial Feasible page',
    aliases: ['partial feasible page', 'partially feasible page'],
    description: 'Submitted domains not fully feasible but marked partially feasible.',
    source: 'backend/controllers/feasibleController.js getNotFeasibleTasks?partial=true',
    stages: [{ $match: PARTIAL_FEASIBLE_MATCH }],
  },
];

const byId = new Map(PAGES.map((p) => [p.id, p]));
export const getPage = (id: string): Page | undefined => byId.get(id);
export const PAGE_IDS = PAGES.map((p) => p.id);
