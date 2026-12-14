import type { JobSnapshot } from '@media-ingest/sdk';
import { sql } from 'kysely';
import type { Database, DatabaseTransaction } from './database.js';

interface UploadStorage {
  uploadMetadata(ownerId: string, id: string): Promise<unknown>;
  removeUpload(ownerId: string, id: string): Promise<void>;
}

async function lock(tx: DatabaseTransaction, ownerId: string, id: string) {
  // Directory names are UUIDs. Case variants may alias on a case-insensitive filesystem.
  await sql`SELECT pg_advisory_xact_lock(hashtext(${ownerId}), hashtext(${id.toLowerCase()}))`.execute(
    tx,
  );
}

function awaitingSubmit(tx: DatabaseTransaction, ownerId: string, id: string) {
  return tx
    .insertInto('media_v2.upload_retention')
    .values({ owner_id: ownerId, upload_id: id.toLowerCase(), state: 'awaiting_submit' })
    .onConflict((conflict) =>
      conflict.columns(['owner_id', 'upload_id']).doUpdateSet({ state: 'awaiting_submit' }),
    )
    .execute();
}

function eligible(db: Database) {
  // Failed jobs can be retried. Include jobs submitted before the retention migration.
  return db
    .selectFrom('media_v2.upload_retention as r')
    .select(['r.owner_id', 'r.upload_id'])
    .where('r.state', '=', 'pending')
    .where('r.next_attempt_at', '<=', sql<Date>`clock_timestamp()`)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('media_v2.jobs as j')
            .select('j.id')
            .whereRef('j.owner_id', '=', 'r.owner_id')
            .where('j.status', '!=', 'completed')
            .where(({ eb, ref }) =>
              eb(sql<string>`${ref('j.request')} #>> '{source,kind}'`, '=', 'upload'),
            )
            .where(({ eb, ref }) =>
              eb(
                sql<string>`lower(${ref('j.request')} #>> '{source,uri}')`,
                '=',
                ref('r.upload_id'),
              ),
            ),
        ),
      ),
    );
}

/**
 * Pending upload removals failed and will be retried. Carries the system error code and class of
 * the first failure, never its message, which names the owner's upload path.
 */
export class UploadCleanupError extends Error {
  constructor(
    readonly failures: number,
    readonly code: string | undefined,
    readonly causeName: string,
  ) {
    super(
      `Upload cleanup failed for ${failures} upload(s)${code ? ` (${code})` : ''}; pending removals will be retried`,
    );
    this.name = 'UploadCleanupError';
  }
}

/** Coordinates consumers of an owner-scoped upload across API processes sharing a volume. */
export class PostgresUploadRetention {
  constructor(
    private readonly db: Database,
    private readonly files: UploadStorage,
  ) {}

  async publish(ownerId: string, id: string, write: () => Promise<void>): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await lock(tx, ownerId, id);
      await write();
      await awaitingSubmit(tx, ownerId, id);
    });
  }

  async read<T>(ownerId: string, id: string, action: () => Promise<T>): Promise<T> {
    return this.db.transaction().execute(async (tx) => {
      await lock(tx, ownerId, id);
      return action();
    });
  }

  /** Called in the enqueue transaction after checking idempotency. */
  async submitted(tx: DatabaseTransaction, job: JobSnapshot, inserted: boolean): Promise<void> {
    const { source } = job.request;
    if (source.kind !== 'upload') return;
    const id = source.uri.toLowerCase();
    await lock(tx, job.ownerId, id);
    if (inserted) {
      // The insertion rolls back if the upload has already been removed.
      await this.files.uploadMetadata(job.ownerId, source.uri);
    } else {
      // CLI replays may have just republished the file for an already completed job.
      // Read its current status after locking rather than using the enqueue snapshot.
      await tx
        .updateTable('media_v2.upload_retention')
        .set({ state: 'pending', next_attempt_at: sql<Date>`now()` })
        .where('owner_id', '=', job.ownerId)
        .where('upload_id', '=', id)
        .where('state', '=', 'awaiting_submit')
        .where(({ exists, selectFrom }) =>
          exists(
            selectFrom('media_v2.jobs')
              .select('id')
              .where('id', '=', job.id)
              .where('owner_id', '=', job.ownerId)
              .where('status', '=', 'completed'),
          ),
        )
        .execute();
    }
    await tx
      .deleteFrom('media_v2.upload_retention')
      .where('owner_id', '=', job.ownerId)
      .where('upload_id', '=', id)
      .where('state', '=', 'awaiting_submit')
      .execute();
  }

  /** The fenced result and its deletion intent must commit together. */
  async completed(tx: DatabaseTransaction, job: JobSnapshot): Promise<void> {
    const { source } = job.request;
    if (source.kind !== 'upload') return;
    const id = source.uri.toLowerCase();
    await lock(tx, job.ownerId, id);
    // Preserve any fresh publication that hasn't been submitted yet.
    await tx
      .insertInto('media_v2.upload_retention')
      .values({ owner_id: job.ownerId, upload_id: id, state: 'pending' })
      .onConflict((conflict) => conflict.columns(['owner_id', 'upload_id']).doNothing())
      .execute();
  }

  /** Preserve failed inputs as standalone uploads when their execution records expire. */
  async preserveExpiredInput(
    tx: DatabaseTransaction,
    job: Pick<JobSnapshot, 'request' | 'ownerId'>,
  ): Promise<void> {
    if (job.request.source.kind !== 'upload') return;
    const id = job.request.source.uri.toLowerCase();
    await lock(tx, job.ownerId, id);
    await awaitingSubmit(tx, job.ownerId, id);
  }

  async drain(limit = 32): Promise<number> {
    const candidates = await eligible(this.db)
      .orderBy('r.next_attempt_at')
      .orderBy('r.owner_id')
      .orderBy('r.upload_id')
      .limit(limit)
      .execute();
    let removed = 0;
    let failures = 0;
    let firstFailure: unknown;
    for (const { owner_id: ownerId, upload_id: id } of candidates) {
      // The eligibility query needs a fresh snapshot after acquiring the lock, even if the
      // database's default transaction isolation is REPEATABLE READ.
      const outcome = await this.db
        .transaction()
        .setIsolationLevel('read committed')
        .execute(async (tx) => {
          await lock(tx, ownerId, id);
          // Submission, publication or another janitor may have won the lock since selection.
          const current = await eligible(tx)
            .where('r.owner_id', '=', ownerId)
            .where('r.upload_id', '=', id)
            .executeTakeFirst();
          if (!current) return 'skipped';
          try {
            await this.files.removeUpload(ownerId, id);
          } catch (error) {
            firstFailure ??= error;
            await tx
              .updateTable('media_v2.upload_retention')
              .set({ next_attempt_at: sql<Date>`clock_timestamp() + interval '30 seconds'` })
              .where('owner_id', '=', ownerId)
              .where('upload_id', '=', id)
              .execute();
            return 'failed';
          }
          await tx
            .deleteFrom('media_v2.upload_retention')
            .where('owner_id', '=', ownerId)
            .where('upload_id', '=', id)
            .execute();
          return 'removed';
        });
      if (outcome === 'removed') removed++;
      if (outcome === 'failed') failures++;
    }
    if (failures) {
      const code =
        firstFailure && typeof firstFailure === 'object' && 'code' in firstFailure
          ? firstFailure.code
          : undefined;
      throw new UploadCleanupError(
        failures,
        typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(code) ? code : undefined,
        firstFailure instanceof Error ? firstFailure.name : 'UnknownError',
      );
    }
    return removed;
  }
}
