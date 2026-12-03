/**
 * One MongoDB connection for the whole app. The configured user should be read-only; on top of that this app only
 * ever issues find / aggregate / distinct / count, and any other command is reported loudly.
 */
import { MongoClient, type Db } from 'mongodb';

let client: MongoClient | undefined;
let db: Db | undefined;

const READ_COMMANDS = new Set(['find', 'aggregate', 'distinct', 'count', 'getMore', 'killCursors', 'hello', 'isMaster', 'ping', 'endSessions', 'buildInfo', 'saslStart', 'saslContinue', 'listCollections', 'listIndexes']);

export async function connectDb(): Promise<Db> {
  if (db) return db;
  const uri = process.env['MONGO_URI'];
  if (!uri) throw new Error('MONGO_URI is not set. Copy .env.example to .env and fill it in.');
  const c = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000, appName: 'tm-chatbot', maxPoolSize: 8, retryWrites: false, monitorCommands: true });
  c.on('commandStarted', (ev) => {
    if (!READ_COMMANDS.has(ev.commandName)) console.error(`⚠ unexpected MongoDB command "${ev.commandName}" (this app is read-only)`);
  });
  await c.connect();
  client = c;
  db = c.db(process.env['MONGO_DB'] ?? 'ACT-TaskManagement');
  return db;
}

export async function closeDb(): Promise<void> {
  await client?.close();
  client = undefined;
  db = undefined;
}

export interface DbInfo { host: string; database: string; counts: Record<string, number> }

/**
 * Which database the bot reads, with record counts. Shown at startup and in /api/health: if these counts differ
 * from the dashboard's, the two read different copies of the data and no rule can make the numbers agree.
 */
export async function dbInfo(d: Db): Promise<DbInfo> {
  const uri = process.env['MONGO_URI'] ?? '';
  const host = /@([^/?]+)/.exec(uri)?.[1] ?? /^mongodb(?:\+srv)?:\/\/([^/?]+)/.exec(uri)?.[1] ?? '?';
  const counts: Record<string, number> = {};
  for (const name of ['domains', 'tasks', 'users', 'qadatas']) counts[name] = await d.collection(name).estimatedDocumentCount();
  return { host, database: d.databaseName, counts };
}
