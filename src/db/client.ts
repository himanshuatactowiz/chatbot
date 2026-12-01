import { MongoClient, type Db } from 'mongodb';

let client: MongoClient | undefined;
let db: Db | undefined;

/** Connects once. The configured user is read-only; we additionally only ever issue find/aggregate/count. */
export async function connectDb(): Promise<Db> {
  if (db) return db;
  const uri = process.env['MONGO_URI'];
  if (!uri) throw new Error('MONGO_URI is not set. Copy .env.example to .env and fill it in.');
  const name = process.env['MONGO_DB'] ?? 'ACT-TaskManagement';
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000, appName: 'tm-chatbot' });
  await client.connect();
  db = client.db(name);
  return db;
}

export async function closeDb(): Promise<void> {
  await client?.close();
  client = undefined;
  db = undefined;
}
