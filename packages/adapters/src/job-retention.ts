import type { JobRecord } from '@media-ingest/sdk';
import { sql } from 'kysely';
import type { Database, DatabaseTransaction } from './database.js';
import type { PostgresUploadRetention } from './upload-retention.js';

/** Removes terminal execution records. Durable results have no job foreign key. */
export class PostgresJobRetention {
  constructor(
    private readonly db: Database,
    private readonly uploads: Pick<PostgresUploadRetention, 'preserveExpiredInput'>,
  ) {}

  /** Deletes one bounded batch of expired records. */
  async drain(): Promise<number> {
    return this.db.transaction().execute(async (tx) => {
      const rows = await tx
        .selectFrom('media_v3.jobs as j')
        .select(['j.id', 'j.owner_id as ownerId', 'j.status', 'j.request'])
        .where('j.expires_at', '<=', sql<Date>`clock_timestamp()`)
        .where('j.status', 'in', ['completed', 'failed'])
        .where(({ eb, or, exists, selectFrom }) =>
          or([
            eb('j.status', '=', 'failed'),
            exists(
              selectFrom('media_v3.results as p')
                .select('p.id')
                .whereRef('p.id', '=', 'j.id')
                .whereRef('p.owner_id', '=', 'j.owner_id'),
            ),
          ]),
        )
        .orderBy('j.expires_at')
        .orderBy('j.id')
        .limit(100)
        .forUpdate('j')
        .skipLocked()
        .execute();
      for (const job of rows) await this.remove(tx, job);
      return rows.length;
    });
  }

  /**
   * Deletes the owner's failed jobs, or only `id`, before they expire and returns how many. Jobs in
   * any other status stay, including one a concurrent retry queued before this took its row lock.
   */
  async clearFailed(ownerId: string, id?: string): Promise<number> {
    return this.db.transaction().execute(async (tx) => {
      let failed = tx
        .selectFrom('media_v3.jobs')
        .select(['id', 'owner_id as ownerId', 'status', 'request'])
        .where('owner_id', '=', ownerId)
        .where('status', '=', 'failed');
      if (id !== undefined) failed = failed.where('id', '=', id);
      const rows = await failed.orderBy('expires_at').orderBy('id').forUpdate().execute();
      for (const job of rows) await this.remove(tx, job);
      return rows.length;
    });
  }

  private async remove(
    tx: DatabaseTransaction,
    job: Pick<JobRecord, 'id' | 'ownerId' | 'status' | 'request'>,
  ): Promise<void> {
    if (job.status === 'failed')
      await this.uploads.preserveExpiredInput(tx, { ownerId: job.ownerId, request: job.request });
    await tx
      .deleteFrom('media_v3.jobs')
      .where('id', '=', job.id)
      .where('owner_id', '=', job.ownerId)
      .execute();
  }
}
