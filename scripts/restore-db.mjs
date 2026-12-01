import 'dotenv/config';
import { createReadStream } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { MongoClient } from 'mongodb';
import { EJSON } from 'bson';

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [k, ...rest] = arg.replace(/^--/, '').split('=');
    return [k, rest.join('=') || 'true'];
  }),
);

const MONGO_URI = args.uri || process.env.MONGO_URI || 'mongodb://localhost:27017/ACT-TaskManagement';
const MONGO_DB = args.db || process.env.MONGO_DB || 'ACT-TaskManagement';
const DUMP_DIR = join(process.cwd(), 'db-dump');
const BATCH_SIZE = 1000;

const files = (await readdir(DUMP_DIR)).filter((f) => f.endsWith('.ejson.gz')).sort();
if (files.length === 0) {
  console.error('No .ejson.gz files found in db-dump/');
  process.exit(1);
}

let allIndexes = {};
try {
  allIndexes = JSON.parse(await readFile(join(DUMP_DIR, '_indexes.json'), 'utf8'));
} catch {
  // Optional
}

const client = new MongoClient(MONGO_URI);
await client.connect();

try {
  const db = client.db(MONGO_DB);
  let totalDocs = 0;

  for (const file of files) {
    const name = file.replace(/\.ejson\.gz$/, '');
    const col = db.collection(name);

    await col.drop().catch(() => {});
    await db.createCollection(name).catch(() => {});

    const rl = createInterface({
      input: createReadStream(join(DUMP_DIR, file)).pipe(createGunzip()),
      crlfDelay: Infinity,
    });

    let batch = [];
    let count = 0;

    for await (const line of rl) {
      if (!line.trim()) continue;
      batch.push(EJSON.parse(line, { relaxed: false }));
      if (batch.length >= BATCH_SIZE) {
        await col.insertMany(batch, { ordered: false });
        count += batch.length;
        batch = [];
      }
    }
    if (batch.length > 0) {
      await col.insertMany(batch, { ordered: false });
      count += batch.length;
    }

    const indexes = (allIndexes[name] || []).filter((idx) => idx.name !== '_id_');
    for (const idx of indexes) {
      const { key, name: idxName, v, ns, ...opts } = idx;
      await col.createIndex(key, { name: idxName, ...opts }).catch((err) => {
        console.warn(`  [warn] index ${name}.${idxName}: ${err.message}`);
      });
    }

    totalDocs += count;
    console.log(`  ${name.padEnd(22)} ${String(count).padStart(7)} docs restored`);
  }

  console.log(`\nRestored ${files.length} collections (${totalDocs} docs) into ${MONGO_DB} at ${MONGO_URI}`);
} finally {
  await client.close();
}
