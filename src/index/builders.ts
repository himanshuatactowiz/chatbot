import type { Db } from 'mongodb';
import { PROJECTIONS, type CollectionName } from '../db/projections.js';
import type { IndexedDoc, Raw } from '../types.js';
import { arr, clean, date, idStr, join, line, num, obj, str, truncate } from '../util.js';

async function fetchAll(db: Db, name: CollectionName): Promise<Raw[]> {
  return (await db.collection(name).find({}, { projection: PROJECTIONS[name] }).toArray()) as Raw[];
}

function groupBy<T>(items: T[], key: (t: T) => string | undefined): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const it of items) {
    const k = key(it);
    if (k === undefined) continue;
    const list = m.get(k);
    if (list) list.push(it);
    else m.set(k, [it]);
  }
  return m;
}

const ms = (v: unknown): string | undefined => {
  const n = num(v);
  return n === undefined ? undefined : `${Math.round(n / 60000)} min`;
};

export interface BuildContext {
  userName: (id: unknown) => string;
  userNames: (ids: unknown) => string[];
}

/** Reads the (allow-listed) collections and builds one readable document per entity. */
export async function buildDocuments(db: Db, log: (m: string) => void = () => undefined): Promise<IndexedDoc[]> {
  const [users, tasks, allDomains, allQa, logs, annotations, annHist, pocs, roles, targets, kpis, ruleSets, qaReports] =
    await Promise.all([
      fetchAll(db, 'users'), fetchAll(db, 'tasks'), fetchAll(db, 'domains'), fetchAll(db, 'qadatas'),
      fetchAll(db, 'activitylogs'), fetchAll(db, 'annotations'), fetchAll(db, 'annotationhistories'),
      fetchAll(db, 'pocs'), fetchAll(db, 'rolepermissions'), fetchAll(db, 'teamkpitargets'),
      fetchAll(db, 'kpisnapshots'), fetchAll(db, 'qa_rule_sets'), fetchAll(db, 'qa_reports'),
    ]);
  // Domains whose task was deleted, and QA records of such/deleted domains, are not live data (the app never shows
  // them; the query engine leaves them out too): keep them out of the retrievable text as well.
  const taskIds = new Set(tasks.map((t) => idStr(t['_id'])).filter((x): x is string => x !== undefined));
  const domains = allDomains.filter((d) => { const t = idStr(d['taskId']); return t !== undefined && taskIds.has(t); });
  const liveDomainIds = new Set(domains.map((d) => idStr(d['_id'])).filter((x): x is string => x !== undefined));
  const qadatas = allQa.filter((q) => { const d = idStr(q['domainId']); return d !== undefined && liveDomainIds.has(d); });
  const skipped = allDomains.length - domains.length + allQa.length - qadatas.length;
  log(`read ${users.length} users, ${tasks.length} tasks, ${domains.length} domains, ${qadatas.length} qa, ${logs.length} logs${skipped ? ` (skipped ${allDomains.length - domains.length} domains / ${allQa.length - qadatas.length} qa records of deleted tasks)` : ''}`);

  const userById = new Map<string, Raw>(users.flatMap((u) => { const id = idStr(u['_id']); return id ? [[id, u] as [string, Raw]] : []; }));
  const ctx: BuildContext = {
    userName: (id) => { const k = idStr(id); return (k && str(userById.get(k)?.['name'])) || 'Unknown user'; },
    userNames: (ids) => arr(ids).map((i) => ctx.userName(i)),
  };
  const taskById = new Map<string, Raw>(tasks.flatMap((t) => { const id = idStr(t['_id']); return id ? [[id, t] as [string, Raw]] : []; }));
  const domainById = new Map<string, Raw>(domains.flatMap((d) => { const id = idStr(d['_id']); return id ? [[id, d] as [string, Raw]] : []; }));
  const domainsByTask = groupBy(domains, (d) => idStr(d['taskId']));
  const qaByDomain = groupBy(qadatas, (q) => idStr(q['domainId']));
  const logsByTask = groupBy(logs, (l) => idStr(l['taskId']));
  const histByAnn = groupBy(annHist, (h) => idStr(h['annotationId']));

  const out: IndexedDoc[] = [];

  // ---- users ----
  for (const u of users) {
    const id = idStr(u['_id']); if (!id) continue;
    const name = ctx.userName(id);
    out.push({
      id: `user:${id}`, type: 'user', title: name,
      text: join([
        `USER ${name}`, line('Role', u['role']), line('Department', u['department']), line('Designation', u['designation']),
        line('Reports to', ctx.userNames(u['reportingTo'])), `Active: ${u['isActive'] === true ? 'yes' : 'no'}`,
      ]),
    });
  }

  // ---- tasks ----
  for (const t of tasks) {
    const id = idStr(t['_id']); if (!id) continue;
    const code = str(t['projectCode']) ?? 'NO-CODE';
    const doms = domainsByTask.get(id) ?? [];
    const statusCounts = new Map<string, number>();
    for (const d of doms) { const s = str(d['status']) ?? 'unknown'; statusCounts.set(s, (statusCounts.get(s) ?? 0) + 1); }
    out.push({
      id: `task:${id}`, type: 'task', title: `${code} – ${str(t['title']) ?? ''}`,
      text: join([
        `TASK ${code}: ${str(t['title']) ?? ''}`, line('Department', t['department']), line('Task type', t['taskType']),
        line('Industry', t['industryType']), line('Delivery type', t['typeOfDelivery']), line('Frequency', t['frequency']),
        line('Assigned by', ctx.userName(t['assignedBy'])),
        line('Assigned to team lead(s)', ctx.userNames(t['assignedToTL'])),
        line('Assigned to developer(s)', ctx.userNames(t['assignedTo'])),
        line('Assigned to manager(s)', ctx.userNames(t['assignedToManager'])),
        line('Assigned date', date(t['taskAssignedDate'])), line('Completed', date(t['completeDate'])),
        line('Delivery start', date(t['deliveryStartDate'])), line('Delivery end', date(t['deliveryEndDate'])),
        line('TL approved', t['tlApproved']), line('Manager approved', t['managerApproved']),
        line('Reopen count', t['reopenCount']), line('Escalation count', t['escalationCount']),
        line('Description', truncate(str(t['description']) ?? '', 500)),
        `Domains (${doms.length}): ${[...statusCounts].map(([s, n]) => `${n} ${s}`).join(', ') || 'none'}`,
        doms.length ? `Domain list: ${doms.slice(0, 25).map((d) => `${str(d['name']) ?? '?'} [${str(d['status']) ?? '?'}]`).join('; ')}` : '',
      ]),
    });
  }

  // ---- domains (+ QA summary) ----
  for (const d of domains) {
    const id = idStr(d['_id']); if (!id) continue;
    const task = taskById.get(idStr(d['taskId']) ?? '');
    const code = str(task?.['projectCode']) ?? 'NO-CODE';
    const sub = obj(d['submission']);
    const qa = qaByDomain.get(id) ?? [];
    const qaLines = qa.map((q) => {
      const people = [...new Set(arr(q['timeLogs']).map((tl) => str(obj(tl)['qaPersonName'])).filter((x): x is string => !!x))];
      return `QA outcome ${str(q['qaOutcome']) ?? 'pending'}, fails ${num(q['qaFailCount']) ?? 0}, attempts ${num(q['qaAttemptCount']) ?? 0}, time ${ms(q['totalQATimeMs']) ?? 'n/a'}${people.length ? `, reviewed by ${people.join(', ')}` : ''}`;
    });
    const delays = arr(d['delayRemarks']).map((r) => str(typeof r === 'string' ? r : obj(r)['remark'] ?? obj(r)['remarks'])).filter((x): x is string => !!x);
    out.push({
      id: `domain:${id}`, type: 'domain', title: `${str(d['name']) ?? 'domain'} (${code})`,
      text: join([
        `DOMAIN ${str(d['name']) ?? ''} of project ${code}${task ? ` "${str(task['title']) ?? ''}"` : ''}`,
        line('Status', d['status']), line('Region', d['Region']), line('Platform', d['typeOfPlatform']),
        line('Developers', ctx.userNames(d['developers'])),
        line('Assigned', date(d['assignDate'])), line('Target date', date(d['targetDate'])), line('Completed', date(d['completeDate'])),
        line('Complexity', sub['complexity']), line('Feasible', sub['feasible']), line('Approx volume', sub['approxVolume']),
        line('Method', sub['method']), line('Countries', sub['country']),
        line('Delayed count', d['delayedCount']), line('Rejected count', d['rejectDomainCount']), line('In R&D count', d['inRDCount']),
        line('Delivered count', d['deliveredCount']), line('Escalations', d['escalationCount']),
        line('Terminated reason', truncate(str(d['terminatedReason']) ?? '', 300)), line('Feasibility category', d['feasibilityCategory']),
        line('Sales outcome', d['salesOutcome']), line('Reopen reason', d['reopenReason']),
        line('Reject reasons', arr(d['rejectReasons']).map((r) => str(typeof r === 'string' ? r : obj(r)['reason'])).filter((x): x is string => !!x)),
        delays.length ? `Delay remarks: ${truncate(delays.join(' | '), 400)}` : '',
        line('Remarks', truncate(str(d['domainRemarks']) ?? '', 300)),
        ...qaLines,
      ]),
    });
  }

  // ---- qa ----
  for (const q of qadatas) {
    const id = idStr(q['_id']); if (!id) continue;
    const dom = domainById.get(idStr(q['domainId']) ?? '');
    const task = taskById.get(idStr(dom?.['taskId']) ?? '');
    const errs = arr(q['qaErrors']).map(obj);
    const errTypes = new Map<string, number>();
    for (const e of errs) { const k = `${str(e['headerName']) ?? '?'}/${str(e['errorType']) ?? '?'}`; errTypes.set(k, (errTypes.get(k) ?? 0) + 1); }
    const people = [...new Set(arr(q['timeLogs']).map((tl) => str(obj(tl)['qaPersonName'])).filter((x): x is string => !!x))];
    out.push({
      id: `qa:${id}`, type: 'qa', title: `QA ${str(dom?.['name']) ?? 'domain'}`,
      text: join([
        `QA RECORD for domain ${str(dom?.['name']) ?? 'unknown'} (project ${str(task?.['projectCode']) ?? 'NO-CODE'})`,
        line('Outcome', q['qaOutcome'] ?? 'pending'), line('Fail count', q['qaFailCount']), line('Attempts', q['qaAttemptCount']),
        line('Total QA time', ms(q['totalQATimeMs'])), line('Submitted by', ctx.userName(q['submittedBy'])),
        line('Assigned QA', ctx.userNames(q['assignedTo'])), line('QA reviewers', people), line('Submitted', date(q['submittedAt'])),
        line('Fail remark', truncate(str(q['qaFailRemark']) ?? '', 300)),
        errs.length ? `Errors (${errs.length}): ${[...errTypes].slice(0, 15).map(([k, n]) => `${k} x${n}`).join('; ')}` : '',
      ]),
    });
  }

  // ---- timeline (one per task) ----
  for (const [taskId, entries] of logsByTask) {
    const task = taskById.get(taskId); if (!task) continue;
    const sorted = [...entries].sort((a, b) => +new Date(String(a['timestamp'])) - +new Date(String(b['timestamp'])));
    const recent = sorted.slice(-60);
    out.push({
      id: `timeline:${taskId}`, type: 'timeline', title: `Activity ${str(task['projectCode']) ?? ''}`,
      text: join([
        `ACTIVITY TIMELINE of project ${str(task['projectCode']) ?? 'NO-CODE'} "${str(task['title']) ?? ''}" (${sorted.length} events${sorted.length > recent.length ? `, last ${recent.length} shown` : ''})`,
        ...recent.map((e) => `${date(e['timestamp']) ?? '?'} | ${clean(str(e['action'])) ?? ''} | by ${str(e['changedBy']) ?? '?'} (${str(e['role']) ?? '?'})${str(e['domainName']) ? ` | ${str(e['domainName'])}` : ''}`),
      ]),
    });
  }

  // ---- annotations (+history) ----
  for (const a of annotations) {
    const id = idStr(a['_id']); if (!id) continue;
    const scopes = obj(a['scopes']);
    const scopeNames = Object.entries(scopes).filter(([, v]) => str(obj(v)['description']) || arr(obj(v)['subScopes']).length).map(([k]) => k);
    const hist = (histByAnn.get(id) ?? []).map((h) => `${str(obj(h['actionBy'])['name']) ?? '?'} (${str(obj(h['actionBy'])['role']) ?? '?'}) ${str(h['action']) ?? ''} on ${date(h['actionAt']) ?? '?'}`);
    const pd = obj(a['proxyDetailes']);
    out.push({
      id: `annotation:${id}`, type: 'annotation', title: `Annotation ${str(a['domainName']) ?? ''}`,
      text: join([
        `ANNOTATION of ${str(a['domainName']) ?? ''}`, line('Region', a['region']), line('Complexity', a['complexity']),
        line('Scopes', scopeNames), line('Total requests', pd['totalRequest'] ?? a['totalRequest']),
        line('Total proxy credit', pd['totalCredit'] ?? a['totalCredit']), line('Version', a['version']),
        line('Assigned', date(a['assignDate'])), line('Completed', date(a['completeDate'])), line('History', hist),
      ]),
    });
  }

  // ---- pocs ----
  for (const p of pocs) {
    const id = idStr(p['_id']); if (!id) continue;
    const fields = arr(p['MandatoryFields']).map((f) => `${str(obj(f)['fieldName']) ?? '?'}${str(obj(f)['description']) ? ` (${truncate(str(obj(f)['description'])!, 80)})` : ''}`);
    out.push({
      id: `poc:${id}`, type: 'poc', title: `POC ${str(p['ProjectCode']) ?? str(p['projectName']) ?? ''}`,
      text: join([
        `POC ${str(p['ProjectCode']) ?? ''}: ${str(p['projectName']) ?? ''}`, line('Industry', p['Industry']), line('Assigned by', p['asignedBy']),
        line('Purpose', truncate(str(p['PurposeOftheProject']) ?? '', 400)), line('Record count', p['RecordCount']),
        line('Client geography', p['ClientGeography']), line('Target websites', p['TargetWebsite']), line('Location coverage', p['LocationCoverage']),
        line('Input parameter', p['InputParameter']), line('Scope of data', truncate(str(p['ScopeOfData']) ?? '', 400)),
        line('Output format', p['OutputFormat']), line('Delivery mode', p['OutputDeliveryMode']), line('Frequency', p['Frequency']),
        line('Timeline', p['Timeline']), line('Notes', truncate(str(p['AdditionalNotes']) ?? '', 300)), line('Mandatory fields', fields),
      ]),
    });
  }

  // ---- role permissions ----
  for (const r of roles) {
    const id = idStr(r['_id']); if (!id) continue;
    const perms = Object.entries(obj(r['permissions']));
    const role = str(r['role']) ?? 'unnamed role';
    out.push({
      id: `role:${id}`, type: 'role', title: `Permissions ${role}`,
      text: join([
        `ROLE PERMISSIONS for ${role}`,
        line('Allowed', perms.filter(([, v]) => v === true).map(([k]) => k)),
        line('Not allowed', perms.filter(([, v]) => v === false).map(([k]) => k)),
      ]),
    });
  }

  // ---- KPI targets & snapshots ----
  for (const t of targets) {
    const id = idStr(t['_id']); if (!id) continue;
    out.push({
      id: `target:${id}`, type: 'target', title: `KPI targets ${str(t['month']) ?? ''}`,
      text: join([`MONTHLY TASK TARGETS for ${str(t['month']) ?? '?'}`, ...arr(t['targets']).map((x) => `${ctx.userName(obj(x)['userId'])}: target ${num(obj(x)['taskTarget']) ?? '?'} tasks`)]),
    });
  }
  for (const k of kpis) {
    const id = idStr(k['_id']); if (!id) continue;
    out.push({
      id: `kpi:${id}`, type: 'kpi', title: `KPI snapshot ${str(k['year'])}-${str(k['month'])}`,
      text: join([`KPI SNAPSHOT ${str(k['year']) ?? '?'}-${str(k['month']) ?? '?'}: ${num(k['totalEligibleDevs']) ?? '?'} eligible developers`, line('Eligible developers', ctx.userNames(k['eligibleDevIds']))]),
    });
  }

  // ---- QA tool: rule sets & reports (summaries) ----
  for (const r of ruleSets) {
    const id = idStr(r['_id']); if (!id) continue;
    out.push({
      id: `qarules:${id}`, type: 'qarules', title: `Rules ${str(r['feedName']) ?? ''}`,
      text: join([`DATA-QA RULE SET "${str(r['feedName']) ?? ''}"`, line('Total columns', r['totalColumns']), line('Total rules', r['totalRules']), line('Columns', Object.keys(obj(r['rules'])))]),
    });
  }
  for (const r of qaReports) {
    const id = idStr(r['_id']); if (!id) continue;
    const summary = arr(r['summary']).map(obj).filter((s) => (num(s['failCount']) ?? 0) > 0).slice(0, 12)
      .map((s) => `${str(s['column']) ?? '?'}/${str(s['rule']) ?? '?'}: ${num(s['failCount'])} failed`);
    out.push({
      id: `qareport:${id}`, type: 'qareport', title: `QA report ${str(r['originalName']) ?? ''}`,
      text: join([
        `DATA-QA REPORT for file "${str(r['originalName']) ?? ''}" on ${date(r['createdAt']) ?? '?'} by ${str(r['createdByName']) ?? '?'}`,
        `Rows: ${num(r['totalRows']) ?? '?'}, passed ${num(r['passedRows']) ?? '?'}, failed ${num(r['failedRows']) ?? '?'}, duplicates ${num(r['duplicateRowCount']) ?? 0}`,
        summary.length ? `Failing checks: ${summary.join('; ')}` : '',
      ]),
    });
  }

  return out;
}
