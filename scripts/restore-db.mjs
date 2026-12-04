// Restores db-dump/ (written by dump-db.mjs) into a MongoDB database, replacing its collections.
// Usage: node scripts/restore-db.mjs [targetUri] [targetDb]
// Defaults: RESTORE_URI / RESTORE_DB env vars, else mongodb://127.0.0.1:27017 and tms_live.
import { createReadStream } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { MongoClient } from 'mongodb';
import { EJSON } from 'bson';

const TARGET_URI = process.argv[2] || process.env.RESTORE_URI || 'mongodb://127.0.0.1:27017';
const TARGET_DB = process.argv[3] || process.env.RESTORE_DB || 'tms_live';
const IN_DIR = join(process.cwd(), 'db-dump');
const BATCH = 1000;

const indexes = JSON.parse(await readFile(join(IN_DIR, '_indexes.json'), 'utf8'));
const files = (await readdir(IN_DIR)).filter((f) => f.endsWith('.ejson.gz')).sort();

const client = new MongoClient(TARGET_URI);
await client.connect();

try {
  const db = client.db(TARGET_DB);
  let totalDocs = 0;

  for (const file of files) {
    const name = file.replace(/\.ejson\.gz$/, '');
    const col = db.collection(name);
    await col.drop().catch(() => {});
    await db.createCollection(name);

    const lines = createInterface({ input: createReadStream(join(IN_DIR, file)).pipe(createGunzip()), crlfDelay: Infinity });
    let batch = [];
    let count = 0;
    for await (const line of lines) {
      if (!line.trim()) continue;
      batch.push(EJSON.parse(line, { relaxed: false }));
      if (batch.length >= BATCH) {
        await col.insertMany(batch, { ordered: false });
        count += batch.length;
        batch = [];
      }
    }
    if (batch.length) {
      await col.insertMany(batch, { ordered: false });
      count += batch.length;
    }

    const specs = (indexes[name] || [])
      .filter((ix) => ix.name !== '_id_')
      .map(({ v, ns, ...spec }) => spec);
    if (specs.length) await col.createIndexes(specs);

    totalDocs += count;
    console.log(`  ${name.padEnd(22)} ${String(count).padStart(7)} docs  ${specs.length} indexes`);
  }

  console.log(`\nRestored ${files.length} collections (${totalDocs} docs) into ${TARGET_DB}`);
} finally {
  await client.close();
}
