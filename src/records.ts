/**
 * Record lookups: the question names specific things (a project code, a website, a person) and asks about their
 * details. Each gets a fixed card with all its readable fields, so any attribute question ("region of RD-655",
 * "who works on bershka.com", "is amazon.in feasible") is answered from the same card.
 */
import type { Db, Document } from 'mongodb';
import { readable } from './metrics/run.js';
import { UnknownValueError, type Refs } from './refs.js';

export interface RecordRef { kind: 'task' | 'domain' | 'user' | 'poc' | 'annotation'; key: string }

export interface Card {
  title: string;
  /** Field name -> readable value: shown as a two-column table. */
  fields?: [string, string][];
  /** Several records (e.g. a task's websites): shown as a table. */
  table?: { columns: string[]; rows: string[][] };
}

const TASK_FIELDS: [string, string][] = [
  ['projectCode', 'Project'], ['title', 'Title'], ['department', 'Department'], ['taskType', 'Task type'], ['industryType', 'Industry'],
  ['typeOfDelivery', 'Delivery'], ['complexity', 'Complexity'], ['country', 'Country'], ['loginType', 'Login type'],
  ['assignedToTL', 'TL'], ['assignedToManager', 'Manager'], ['assignedTo', 'Assigned to'], ['taskAssignedDate', 'Assigned'], ['completeDate', 'Completed'],
  ['tlApproved', 'TL approved'], ['managerApproved', 'Manager approved'],
  ['frequency', 'Frequency'], ['sampleFileRequired', 'Sample file required'],
  ['requiredValumeOfSampleFile', 'Required sample volume'], ['oputputFormat', 'Output / sample file format'], ['expectedDeliveryCount', 'Expected deliveries'],
  ['reopenCount', 'Reopened'], ['escalationCount', 'Escalations'], ['description', 'Description'],
];
const DOMAIN_FIELDS: [string, string][] = [
  ['name', 'Website'], ['taskId', 'Project'], ['status', 'Status'], ['Region', 'Region'], ['typeOfPlatform', 'Platform'], ['developers', 'Developers'],
  ['assignDate', 'Assigned'], ['targetDate', 'Target date'], ['oldTargetDate', 'Previous target date'], ['completeDate', 'Completed'], ['delayedCount', 'Times delayed'],
  ['rejectDomainCount', 'Times rejected'], ['inRDCount', 'Times in R&D'], ['qaSkipped', 'QA skipped'],
  ['submission.feasible', 'Feasible'], ['submission.partialFeasible', 'Partially feasible'], ['submission.feasibilityCategory', 'Feasibility category'],
  ['feasibilityCategory', 'Feasibility reason'], ['salesOutcome', 'Sales outcome'], ['postedToClient', 'Posted to client'],
  ['reopenReason', 'Reopen reason'], ['reopenAccountableTeam', 'Accountable team'], ['terminatedReason', 'Terminated reason'],
];
const USER_FIELDS: [string, string][] = [['name', 'Name'], ['role', 'Role'], ['designation', 'Designation'], ['department', 'Department'], ['reportingTo', 'Reports to'], ['isActive', 'Active']];
const POC_FIELDS: [string, string][] = [
  ['ProjectCode', 'Project'], ['projectName', 'POC name'], ['asignedBy', 'Assigned by'], ['Industry', 'Industry'],
  ['OutputFormat', 'Output format'], ['OutputDeliveryMode', 'Delivery mode'], ['Frequency', 'Frequency'],
  ['Timeline', 'Timeline'], ['RecordCount', 'Record count'], ['ClientGeography', 'Client geography'], ['date', 'Date'],
];
const ANNOTATION_FIELDS: [string, string][] = [
  ['domainName', 'Website'], ['region', 'Region'], ['complexity', 'Complexity'], ['version', 'Version'],
  ['tl', 'TL'], ['assignDate', 'Assigned'], ['completeDate', 'Completed'],
];

const projection = (fields: [string, string][]): Document => Object.fromEntries(fields.map(([f]) => [f, 1]));
const pick = (doc: Document, path: string): unknown => path.split('.').reduce<unknown>((cur, p) => (cur && typeof cur === 'object' ? (cur as Document)[p] : undefined), doc);

async function asFields(doc: Document, fields: [string, string][], refs: Refs): Promise<[string, string][]> {
  const out: [string, string][] = [];
  for (const [f, label] of fields) {
    let v = await readable(pick(doc, f), refs);
    if (f === 'description' && v.length > 300) v = `${v.slice(0, 299)}…`;
    if (v) out.push([label, v]);
  }
  return out;
}

async function asTable(docs: Document[], fields: [string, string][], refs: Refs): Promise<NonNullable<Card['table']>> {
  const rows = await Promise.all(docs.map((d) => Promise.all(fields.map(([f]) => readable(pick(d, f), refs)))));
  // Columns empty for every record are left out.
  const keep = fields.map((_, i) => rows.some((r) => r[i])).map((k, i) => (k ? i : -1)).filter((i) => i >= 0);
  return { columns: keep.map((i) => (fields[i] as [string, string])[1]), rows: rows.map((r) => keep.map((i) => r[i] as string)) };
}

export async function recordCards(db: Db, refs: Refs, refsWanted: RecordRef[]): Promise<Card[]> {
  const cards: Card[] = [];
  const live = await refs.liveClause('domains');
  const domainMatch = (m: Document): Document => (live ? { $and: [m, live] } : m);
  for (const r of refsWanted) {
    if (r.kind === 'task') {
      const { id, code } = await refs.taskId(r.key);
      const task = await db.collection('tasks').findOne({ _id: id }, { projection: projection(TASK_FIELDS) });
      if (task) cards.push({ title: `Task ${code}`, fields: await asFields(task, TASK_FIELDS, refs) });
      const domains = await db.collection('domains').find(domainMatch({ taskId: id }), { projection: projection(DOMAIN_FIELDS) }).limit(200).toArray();
      cards.push({ title: `Websites (domains) of ${code}: ${domains.length}`, table: await asTable(domains, DOMAIN_FIELDS.filter(([f]) => f !== 'taskId'), refs) });
    } else if (r.kind === 'domain') {
      const sites = await refs.findSites(r.key);
      if (!sites.length) throw new UnknownValueError(`I couldn't find a website matching "${r.key}".`);
      const docs = await db.collection('domains').find(domainMatch({ name: { $in: sites.slice(0, 20).map((s) => s.name) } }), { projection: projection(DOMAIN_FIELDS) }).toArray();
      if (docs.length === 1) cards.push({ title: `Website ${String(docs[0]?.['name'] ?? '').trim()}`, fields: await asFields(docs[0] as Document, DOMAIN_FIELDS, refs) });
      else cards.push({ title: `Websites matching ${r.key}: ${docs.length}`, table: await asTable(docs, DOMAIN_FIELDS, refs) });
    } else if (r.kind === 'poc') {
      const { id, code } = await refs.taskId(r.key);
      const poc = await db.collection('pocs').findOne({ taskId: id }, { projection: projection(POC_FIELDS) });
      if (!poc) throw new UnknownValueError(`I couldn't find a POC document for "${code}".`);
      cards.push({ title: `POC ${code}`, fields: await asFields(poc, POC_FIELDS, refs) });
    } else if (r.kind === 'annotation') {
      const docs = await db.collection('annotations').find({ domainName: { $regex: r.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }, { projection: projection(ANNOTATION_FIELDS) }).limit(20).toArray();
      if (!docs.length) throw new UnknownValueError(`I couldn't find an annotation matching "${r.key}".`);
      if (docs.length === 1) cards.push({ title: `Annotation ${String(docs[0]?.['domainName'] ?? '')}`, fields: await asFields(docs[0] as Document, ANNOTATION_FIELDS, refs) });
      else cards.push({ title: `Annotations matching ${r.key}: ${docs.length}`, table: await asTable(docs, ANNOTATION_FIELDS, refs) });
    } else {
      const p = await refs.onePerson(r.key);
      const user = await db.collection('users').findOne({ _id: p.id }, { projection: projection(USER_FIELDS) });
      if (user) cards.push({ title: p.name, fields: await asFields(user, USER_FIELDS, refs) });
    }
  }
  return cards;
}
