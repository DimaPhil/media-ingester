import { sql } from 'kysely';
import type { Database } from './database.js';
import type { PostgresUploadRetention } from './upload-retention.js';

/** Bounded expiry of terminal execution records. Durable results have no job foreign key. */
export class PostgresJobRetention {
  constructor(
    private readonly db: Database,
    private readonly uploads: Pick<PostgresUploadRetention, 'preserveExpiredInput'>,
  ) {}

  async drain(): Promise<number> {
    return this.db.transaction().execute(async (tx) => {
      const rows = await tx
        .selectFrom('media_v1.jobs as j')
        .select('j.data')
        .where('j.expires_at', '<=', sql<Date>`clock_timestamp()`)
        .where('j.status', 'in', ['completed', 'failed'])
        .where(({ eb, or, exists, selectFrom, ref }) =>
          or([
            eb('j.status', '=', 'failed'),
            exists(
              selectFrom('media_v1.processed_media as p')
                .select('p.id')
                .where(
                  'p.id',
                  '=',
                  sql<string>`coalesce((${ref('j.data')}->>'cachedFrom')::uuid, ${ref('j.id')})`,
                )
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
      for (const { data: job } of rows) {
        if (job.status === 'failed') await this.uploads.preserveExpiredInput(tx, job);
        await tx
          .deleteFrom('media_v1.jobs')
          .where('id', '=', job.id)
          .where('owner_id', '=', job.ownerId)
          .execute();
      }
      return rows.length;
    });
  }
}
