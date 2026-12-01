import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ObjectId, type Db } from 'mongodb';
import { PROJECTIONS, type CollectionName } from './projections.js';

export type FieldType = 'string' | 'number' | 'boolean' | 'date' | 'objectId' | 'array' | 'object' | 'mixed';

export interface ScannedField {
  path: string;
  type: FieldType;
  isArray?: boolean;
  unwind?: string;
  ref?: CollectionName;
  distinctValues?: string[];
  distinctCount?: number;
  sampleValues?: string[];
  description?: string;
}

export interface ScannedCollection {
  collection: CollectionName;
  description?: string;
  docCount: number;
  fields: Record<string, ScannedField>;
}

export interface ScannedSchema {
  version: 1;
  scannedAt: string;
  collections: Record<CollectionName, ScannedCollection>;
}

const SCHEMA_PATH = resolve('data/schema.json');
const DESCRIPTIONS_PATH = resolve('config/descriptions.json');
const SAMPLE_LIMIT = 2000;
const ENUM_THRESHOLD = 25;

const COLLECTIONS = Object.keys(PROJECTIONS) as CollectionName[];

/** Structural fallback for ObjectId links when a collection or field has no sample values. */
const FALLBACK_LINKS: Partial<Record<CollectionName, Record<string, CollectionName>>> = {
  domains: { taskId: 'tasks' },
  qadatas: { domainId: 'domains' },
  activitylogs: { taskId: 'tasks' },
  annotationhistories: { annotationId: 'annotations' },
  pocs: { taskId: 'tasks' },
};

interface DescriptionsFile {
  _collections?: Record<string, string>;
  [collection: string]: Record<string, string> | undefined;
}

export function loadDescriptions(): DescriptionsFile {
  if (!existsSync(DESCRIPTIONS_PATH)) return {};
  try {
    return JSON.parse(readFileSync(DESCRIPTIONS_PATH, 'utf8')) as DescriptionsFile;
  } catch {
    return {};
  }
}

interface FieldAcc {
  types: Set<FieldType>;
  isArray: boolean;
  unwind?: string;
  sampleIds: string[];
}

function isObjectId(v: unknown): v is ObjectId {
  return v instanceof ObjectId || (typeof v === 'object' && v !== null && '_bsontype' in v && (v as { _bsontype: string })._bsontype === 'ObjectId');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date) && !isObjectId(v) && !('_bsontype' in v);
}

function addField(acc: Map<string, FieldAcc>, path: string, type?: FieldType, isArray = false, unwind?: string, oid?: ObjectId): void {
  let entry = acc.get(path);
  if (!entry) {
    entry = { types: new Set(), isArray: false, ...(unwind ? { unwind } : {}), sampleIds: [] };
    acc.set(path, entry);
  }
  if (type) entry.types.add(type);
  if (isArray) entry.isArray = true;
  if (unwind && !entry.unwind) entry.unwind = unwind;
  if (oid && entry.sampleIds.length < 25) entry.sampleIds.push(oid.toHexString());
}

function walkDoc(doc: Record<string, unknown>, prefix: string, unwind: string | undefined, acc: Map<string, FieldAcc>): void {
  for (const [key, val] of Object.entries(doc)) {
    if (key === '_id' && !prefix) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    if (val === null || val === undefined) {
      addField(acc, path, undefined, false, unwind);
      continue;
    }
    if (Array.isArray(val)) {
      let hasObjectElem = false;
      for (const elem of val) {
        if (elem === null || elem === undefined) continue;
        if (isPlainObject(elem)) {
          hasObjectElem = true;
          walkDoc(elem, path, unwind ?? path, acc);
        } else if (elem instanceof Date) {
          addField(acc, path, 'date', true, unwind);
        } else if (isObjectId(elem)) {
          addField(acc, path, 'objectId', true, unwind, elem);
        } else if (typeof elem === 'boolean') {
          addField(acc, path, 'boolean', true, unwind);
        } else if (typeof elem === 'number') {
          addField(acc, path, 'number', true, unwind);
        } else if (typeof elem === 'string') {
          addField(acc, path, 'string', true, unwind);
        }
      }
      if (hasObjectElem || val.length === 0) {
        addField(acc, path, 'array', true, unwind);
      }
      continue;
    }
    if (isPlainObject(val)) {
      const keys = Object.keys(val);
      if (keys.length === 0) addField(acc, path, 'object', false, unwind);
      else walkDoc(val, path, unwind, acc);
      continue;
    }
    if (val instanceof Date) addField(acc, path, 'date', false, unwind);
    else if (isObjectId(val)) addField(acc, path, 'objectId', false, unwind, val);
    else if (typeof val === 'boolean') addField(acc, path, 'boolean', false, unwind);
    else if (typeof val === 'number') addField(acc, path, 'number', false, unwind);
    else if (typeof val === 'string') addField(acc, path, 'string', false, unwind);
  }
}

function resolveType(types: Set<FieldType>): FieldType {
  if (types.size === 0) return 'mixed';
  if (types.size === 1) return [...types][0] as FieldType;
  if (types.has('array') && types.size === 2) {
    const other = [...types].find((t) => t !== 'array');
    if (other) return other;
  }
  return 'mixed';
}

export async function scanSchema(db: Db, log?: (msg: string) => void): Promise<ScannedSchema> {
  const descriptions = loadDescriptions();
  const collDescs = descriptions._collections ?? {};

  // Load _id sets for reference detection (users, tasks, domains)
  const loadIds = async (c: CollectionName): Promise<Set<string>> => {
    const rows = await db.collection(c).find({}, { projection: { _id: 1 } }).toArray();
    return new Set(rows.map((r) => (r['_id'] as ObjectId).toHexString()));
  };
  const [userIds, taskIds, domainIds] = await Promise.all([loadIds('users'), loadIds('tasks'), loadIds('domains')]);

  const detectRef = (coll: CollectionName, path: string, sampleIds: string[]): CollectionName | undefined => {
    const fb = FALLBACK_LINKS[coll]?.[path];
    if (fb) return fb;
    if (!sampleIds.length) return undefined;
    if (sampleIds.some((id) => userIds.has(id))) return 'users';
    if (sampleIds.some((id) => taskIds.has(id))) return 'tasks';
    if (sampleIds.some((id) => domainIds.has(id))) return 'domains';
    return undefined;
  };

  const collections = {} as Record<CollectionName, ScannedCollection>;

  for (const coll of COLLECTIONS) {
    const proj = PROJECTIONS[coll];
    const [docCount, docs] = await Promise.all([
      db.collection(coll).countDocuments(),
      db.collection(coll).find({}, { projection: proj }).sort({ _id: -1 }).limit(SAMPLE_LIMIT).toArray(),
    ]);

    const acc = new Map<string, FieldAcc>();
    for (const doc of docs) walkDoc(doc, '', undefined, acc);

    // Ensure every allow-listed top-level or dotted path that appeared in docs is captured;
    // also fetch distinct values for string fields in parallel.
    const fields: Record<string, ScannedField> = {};
    const fieldDescs = descriptions[coll] ?? {};

    const entries = [...acc.entries()].sort(([a], [b]) => a.localeCompare(b));
    await Promise.all(
      entries.map(async ([path, info]) => {
        const type = resolveType(info.types);
        const field: ScannedField = {
          path,
          type,
          ...(info.isArray ? { isArray: true } : {}),
          ...(info.unwind ? { unwind: info.unwind } : {}),
          ...(fieldDescs[path] ? { description: fieldDescs[path] } : {}),
        };

        if (type === 'objectId') {
          const ref = detectRef(coll, path, info.sampleIds);
          if (ref) field.ref = ref;
        }

        if (type === 'string') {
          try {
            const raw = await db.collection(coll).distinct(path);
            const vals = raw
              .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
              .sort((a, b) => a.localeCompare(b));
            field.distinctCount = vals.length;
            if (vals.length > 0 && vals.length <= ENUM_THRESHOLD) {
              field.distinctValues = vals;
            } else if (vals.length > ENUM_THRESHOLD) {
              field.sampleValues = vals.slice(0, 6);
            }
          } catch {
            // Some nested paths may not support distinct if mixed; ignore
          }
        }

        fields[path] = field;
      }),
    );

    // Preserve deterministic key order
    const orderedFields: Record<string, ScannedField> = {};
    for (const [k] of entries) {
      const f = fields[k];
      if (f) orderedFields[k] = f;
    }

    collections[coll] = {
      collection: coll,
      ...(collDescs[coll] ? { description: collDescs[coll] } : {}),
      docCount,
      fields: orderedFields,
    };
    log?.(`  scanned ${coll}: ${docCount} docs, ${entries.length} fields`);
  }

  const schema: ScannedSchema = {
    version: 1,
    scannedAt: new Date().toISOString(),
    collections,
  };
  saveSchema(schema);
  return schema;
}

export function saveSchema(schema: ScannedSchema): void {
  mkdirSync(dirname(SCHEMA_PATH), { recursive: true });
  writeFileSync(SCHEMA_PATH, JSON.stringify(schema, null, 2), 'utf8');
}

export function loadSchema(): ScannedSchema | undefined {
  if (!existsSync(SCHEMA_PATH)) return undefined;
  try {
    return JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as ScannedSchema;
  } catch {
    return undefined;
  }
}
