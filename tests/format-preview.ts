import 'dotenv/config';
import { QueryEngine } from '../src/analytics/engine.js';
import { TOOL_BY_NAME } from '../src/analytics/tools.js';
import { closeDb, connectDb } from '../src/db/client.js';
import { formatToolRuns } from '../src/graph/format.js';

const db = await connectDb();
const engine = new QueryEngine(db);
const calls: [string, unknown][] = [
  ['team_hierarchy', { person: 'Krushil Gajjar' }],
  ['person_overview', { person: 'Hrithik Joshi' }],
  ['person_overview', { person: 'Ranjana' }],
  ['developer_workload', { topN: 5 }],
  ['delayed_or_overdue_domains', { limit: 4 }],
  ['qa_pass_rate', { groupBy: 'qaPerson' }],
  ['tasks_timeline_stats', {}],
  ['terminations_breakdown', {}],
  ['kpi_target_progress', {}],
  ['annotation_stats', {}],
  ['group_count', { entity: 'domains', groupBy: 'status' }],
  ['list_records', { entity: 'domains', filters: [{ field: 'status', value: 'On-Hold' }], fields: ['name', 'projectCode', 'developers', 'targetDate'], limit: 3 }],
  ['count', { entity: 'domains', filters: [{ field: 'status', value: 'Terminated' }] }],
];
for (const [name, args] of calls) {
  const output = await TOOL_BY_NAME.get(name)!.execute(args, { engine, db });
  console.log(`\n===== ${name} =====\n${formatToolRuns([{ tool: name, args, output }])}`);
}
await closeDb();
