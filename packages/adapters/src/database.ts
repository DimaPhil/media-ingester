import { Kysely, PostgresDialect, type Transaction } from 'kysely';
import { Pool } from 'pg';
import type { DB } from './database.generated.js';

export type Database = Kysely<DB>;
export type DatabaseTransaction = Transaction<DB>;

/**
 * A running job renews its lease every 20 seconds. Connections that outlive that gap stay open
 * for the whole job; pg's 10-second default closed them during each long step, and opening one
 * to a remote database (TCP, TLS and authentication) took over a second before the next write.
 * An open idle connection sends no queries, so it does not keep a suspended database awake.
 */
const IDLE_CONNECTION_MS = 30_000;

export function createDatabase(
  url: string,
  max = 10,
  onIdleError?: (error: Error) => void,
): Database {
  const pool = new Pool({
    connectionString: url,
    max,
    enableChannelBinding: true,
    idleTimeoutMillis: IDLE_CONNECTION_MS,
  });
  pool.on('error', (error) => onIdleError?.(error));
  return new Kysely({ dialect: new PostgresDialect({ pool }) });
}
