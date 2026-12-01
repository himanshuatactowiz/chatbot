import { MongoClient, type Db } from 'mongodb';
import { countDbCall } from '../perf/metrics.js';

let client: MongoClient | undefined;
let db: Db | undefined;
let connecting: Promise<Db> | undefined;

/** Commands this app issues. Anything else is reported loudly (the DB user should be read-only anyway). */
const READ_COMMANDS = new Set(['find', 'aggregate', 'distinct', 'count', 'getMore', 'killCursors', 'hello', 'isMaster', 'ping', 'endSessions', 'buildInfo', 'saslStart', 'saslContinue', 'listCollections', 'listIndexes']);
const DATA_COMMANDS = new Set(['find', 'aggregate', 'distinct', 'count']);

/**
 * Connects once and reuses the pool for every question. The configured user is read-only; we additionally only
 * ever issue find/aggregate/distinct/count, and the command monitor flags any other command.
 */
export async function connectDb(): Promise<Db> {
  if (db) return db;
  connecting ??= (async () => {
    const uri = process.env['MONGO_URI'];
    if (!uri) throw new Error('MONGO_URI is not set. Copy .env.example to .env and fill it in.');
    const name = process.env['MONGO_DB'] ?? 'ACT-TaskManagement';
    const c = new MongoClient(uri, {
      serverSelectionTimeoutMS: 10_000,
      appName: 'tm-chatbot',
      // A few warm connections: one question can run several queries in parallel (value lists, link sub-queries).
      minPoolSize: 2,
      maxPoolSize: 16,
      maxIdleTimeMS: 10 * 60_000,
      retryWrites: false,
      compressors: ['zlib'],
      monitorCommands: true,
    });
    c.on('commandStarted', (ev) => {
      if (!READ_COMMANDS.has(ev.commandName)) console.error(`⚠ unexpected MongoDB command "${ev.commandName}" (this app is read-only)`);
      else if (DATA_COMMANDS.has(ev.commandName)) countDbCall();
    });
    await c.connect();
    client = c;
    db = c.db(name);
    return db;
  })().finally(() => { connecting = undefined; });
  return connecting;
}

export async function closeDb(): Promise<void> {
  await client?.close();
  client = undefined;
  db = undefined;
}
