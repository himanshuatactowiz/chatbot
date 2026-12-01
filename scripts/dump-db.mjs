import 'dotenv/config';
import { createWriteStream } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createGzip } from 'node:zlib';
import { MongoClient } from 'mongodb';
import { EJSON } from 'bson';

const MONGO_URI = process.env.MONGO_URI;
const MONGO_DB = process.env.MONGO_DB || 'ACT-TaskManagement';
const OUT_DIR = join(process.cwd(), 'db-dump');

if (!MONGO_URI) {
  console.error('Missing MONGO_URI in .env');
  process.exit(1);
}

await mkdir(OUT_DIR, { recursive: true });

const client = new MongoClient(MONGO_URI);
await client.connect();

try {
  const db = client.db(MONGO_DB);
  const collections = (await db.listCollections().toArray())
    .filter((c) => c.type !== 'view')
    .sort((a, b) => a.name.localeCompare(b.name));

  const allIndexes = {};
  let totalDocs = 0;
  let totalBytes = 0;

  for (const { name } of collections) {
    const col = db.collection(name);
    allIndexes[name] = await col.indexes();

    const outPath = join(OUT_DIR, `${name}.ejson.gz`);
    const gzip = createGzip({ level: 9 });
    const fileStream = createWriteStream(outPath);
    gzip.pipe(fileStream);

    const finished = new Promise((resolve, reject) => {
      fileStream.on('finish', resolve);
      fileStream.on('error', reject);
      gzip.on('error', reject);
    });

    let count = 0;
    const cursor = col.find({});
    for await (const doc of cursor) {
      const line = EJSON.stringify(doc, { relaxed: false }) + '\n';
      if (!gzip.write(line)) {
        await new Promise((resolve) => gzip.once('drain', resolve));
      }
      count++;
    }

    gzip.end();
    await finished;

    const { size } = await stat(outPath);
    totalDocs += count;
    totalBytes += size;
    console.log(`  ${name.padEnd(22)} ${String(count).padStart(7)} docs  (${(size / 1024).toFixed(1)} KB)`);
  }

  await writeFile(join(OUT_DIR, '_indexes.json'), JSON.stringify(allIndexes, null, 2) + '\n', 'utf8');
  console.log(`\nDumped ${collections.length} collections (${totalDocs} docs, ${(totalBytes / (1024 * 1024)).toFixed(2)} MB compressed) to db-dump/`);
} finally {
  await client.close();
}
