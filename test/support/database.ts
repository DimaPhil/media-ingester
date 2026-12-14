import { sql } from 'kysely';
import type { Database } from '../../packages/adapters/src/database.js';

/** Run before creating a SQL client: integration suites intentionally reset this schema. */
export function requireDisposableDatabase(url: string): string {
  const parsed = new URL(url);
  const name = decodeURIComponent(parsed.pathname.slice(1));
  if (
    !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
    Array.from(parsed.searchParams.keys()).some((key) => key !== 'sslmode') ||
    !/(?:^|[_-])test(?:$|[_-])/.test(name)
  )
    throw new Error(
      'TEST_DATABASE_URL must name a disposable database with a separate "test" component; tests reset media_v2 tables',
    );
  return url;
}

/** The integration database URL. Skipping the PostgreSQL suites must be an explicit choice. */
export function testDatabaseUrl(): string | undefined {
  const url = process.env.TEST_DATABASE_URL;
  if (url) return requireDisposableDatabase(url);
  if (process.env.MEDIA_SKIP_DB_TESTS === '1') return undefined;
  throw new Error(
    'TEST_DATABASE_URL is unset; see README.md, or set MEDIA_SKIP_DB_TESTS=1 to skip the PostgreSQL suites knowingly',
  );
}

export async function verifyDisposableDatabase(database: Database, url: string): Promise<void> {
  const expected = decodeURIComponent(new URL(requireDisposableDatabase(url)).pathname.slice(1));
  const {
    rows: [row],
  } = await sql<{ name: string }>`SELECT current_database() AS name`.execute(database);
  if (row?.name !== expected)
    throw new Error('Connected database differs from the disposable test database');
}

/**
 * Serializes suites that share the test database: they migrate, truncate and count shared tables,
 * so running them in parallel workers races. Call first in beforeAll; await the result in afterAll.
 */
export async function lockDatabase(database: Database): Promise<() => Promise<void>> {
  const session = await database.startTransaction().execute();
  try {
    await sql`SELECT pg_advisory_xact_lock(7368223)`.execute(session);
  } catch (error) {
    await session.rollback().execute();
    throw error;
  }
  return async () => {
    if (!session.isRolledBack) await session.rollback().execute();
  };
}
