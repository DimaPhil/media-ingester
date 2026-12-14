import { Kysely, PostgresDialect, type Transaction } from 'kysely';
import { Pool } from 'pg';
import type { DB } from './database.generated.js';

export type Database = Kysely<DB>;
export type DatabaseTransaction = Transaction<DB>;

export function createDatabase(
  url: string,
  max = 10,
  onIdleError?: (error: Error) => void,
): Database {
  const pool = new Pool({ connectionString: url, max, enableChannelBinding: true });
  pool.on('error', (error) => onIdleError?.(error));
  return new Kysely({ dialect: new PostgresDialect({ pool }) });
}
