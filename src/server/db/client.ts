import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';

export type Db = NodePgDatabase<typeof schema>;

export interface DbHandle {
  pool: Pool;
  db: Db;
}

export function createDb(databaseUrl: string, options: { logQueries?: boolean } = {}): DbHandle {
  const pool = new Pool({ connectionString: databaseUrl, max: 10 });
  const db = drizzle(pool, { schema, logger: options.logQueries ?? false });
  return { pool, db };
}
