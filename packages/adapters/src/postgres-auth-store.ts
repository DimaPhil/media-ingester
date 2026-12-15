import type { Database } from './database.js';

/** Values contain only hashed bearer/code keys. `take` consumes codes atomically across instances. */
export class PostgresAuthStore {
  constructor(
    private readonly database: Database,
    private readonly now: () => number = Date.now,
  ) {}

  async put(key: string, value: unknown, expiresAt: number): Promise<void> {
    const entry = { value: JSON.stringify(value), expires_at: expiresAt };
    await this.database
      .insertInto('media_v3.auth_entries')
      .values({ key, ...entry })
      .onConflict((conflict) => conflict.column('key').doUpdateSet(entry))
      .execute();
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    const row = await this.database
      .selectFrom('media_v3.auth_entries')
      .select('value')
      .where('key', '=', key)
      .where('expires_at', '>', String(this.now()))
      .executeTakeFirst();
    return (row?.value as T | undefined) ?? null;
  }

  async take<T = unknown>(key: string): Promise<T | null> {
    const row = await this.database
      .deleteFrom('media_v3.auth_entries')
      .where('key', '=', key)
      .returning(['value', 'expires_at'])
      .executeTakeFirst();
    return row && Number(row.expires_at) > this.now() ? (row.value as T) : null;
  }

  /** Unexpired entries, for checking that this version can read every stored record. */
  async entries(): Promise<Array<{ key: string; value: unknown }>> {
    return this.database
      .selectFrom('media_v3.auth_entries')
      .select(['key', 'value'])
      .where('expires_at', '>', String(this.now()))
      .orderBy('key')
      .execute();
  }

  async delete(key: string): Promise<void> {
    await this.database.deleteFrom('media_v3.auth_entries').where('key', '=', key).execute();
  }

  async prune(): Promise<number> {
    const result = await this.database
      .deleteFrom('media_v3.auth_entries')
      .where('expires_at', '<=', String(this.now()))
      .executeTakeFirst();
    return Number(result.numDeletedRows);
  }
}
