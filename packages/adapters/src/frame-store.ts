import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { sql } from 'kysely';
import { MediaError } from '@media-ingest/sdk';
import type { Database } from './database.js';

/** Days a frame without a retained result is kept, counted from its last render. */
export const ORPHAN_FRAME_DAYS = 30;
/** Serializes writes and removal so a removed file is never one a concurrent job just stored. */
const FRAME_LOCK = 716385902;
const frameId = /^[0-9a-f]{64}$/;
const ownerId = /^[a-zA-Z0-9_-]{1,100}$/;

function frameReference(db: Database, owner: string, id: string) {
  return db
    .selectFrom('media_v1.article_frames')
    .select('id')
    .where('owner_id', '=', owner)
    .where('id', '=', id)
    .limit(1)
    .executeTakeFirst();
}

export interface FrameStore {
  /** Stores WebP bytes for a job and returns their SHA-256, the frame ID. Idempotent. */
  put(owner: string, jobId: string, bytes: Uint8Array): Promise<string>;
  /** The bytes of a frame this owner has, or null. */
  read(owner: string, id: string): Promise<Uint8Array | null>;
}

/**
 * Article frames as content-addressed files under `<workRoot>/frames/<owner>/`, with a
 * PostgreSQL row per owner, frame and job. A frame lives as long as a retained result of one of
 * its jobs, and retained results do not expire. `sweep` removes frames whose jobs left no result
 * (a failed or abandoned run) once they are 30 days old.
 */
export class PostgresFrameStore implements FrameStore {
  private readonly root: string;
  constructor(
    private readonly db: Database,
    workRoot: string,
  ) {
    this.root = join(resolve(workRoot), 'frames');
  }

  private path(owner: string, id: string): string {
    if (!ownerId.test(owner) || !frameId.test(id))
      throw new MediaError('invalid_input', 'Invalid frame identifier');
    return join(this.root, owner, id.slice(0, 2), `${id}.webp`);
  }

  async put(owner: string, jobId: string, bytes: Uint8Array): Promise<string> {
    if (!bytes.length) throw new MediaError('invalid_media', 'A frame cannot be empty');
    const id = createHash('sha256').update(bytes).digest('hex');
    const path = this.path(owner, id);
    await this.db.transaction().execute(async (transaction) => {
      await sql`SELECT pg_advisory_xact_lock(${FRAME_LOCK})`.execute(transaction);
      // A new render of an old orphan restarts its retention period.
      await transaction
        .insertInto('media_v1.article_frames')
        .values({ owner_id: owner, id, job_id: jobId, bytes: bytes.length })
        .onConflict((conflict) =>
          conflict
            .columns(['owner_id', 'id', 'job_id'])
            .doUpdateSet({ created_at: sql<Date>`clock_timestamp()` }),
        )
        .execute();
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, bytes, { mode: 0o600 });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    });
    return id;
  }

  async read(owner: string, id: string): Promise<Uint8Array | null> {
    if (!frameId.test(id)) return null;
    const row = await frameReference(this.db, owner, id);
    if (!row) return null;
    try {
      return await readFile(this.path(owner, id));
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
      throw error;
    }
  }

  /** Removes up to `limit` expired orphan records and the files nothing refers to any more. */
  async sweep(limit = 100): Promise<number> {
    return this.db.transaction().execute(async (transaction) => {
      await sql`SELECT pg_advisory_xact_lock(${FRAME_LOCK})`.execute(transaction);
      const orphans = transaction
        .selectFrom('media_v1.article_frames as o')
        .select(['o.owner_id', 'o.id', 'o.job_id'])
        .where(
          'o.created_at',
          '<',
          sql<Date>`clock_timestamp() - make_interval(days => ${ORPHAN_FRAME_DAYS})`,
        )
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('media_v1.processed_media as p')
                .select('p.id')
                .whereRef('p.id', '=', 'o.job_id')
                .whereRef('p.owner_id', '=', 'o.owner_id'),
            ),
          ),
        )
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('media_v1.jobs as j')
                .select('j.id')
                .whereRef('j.id', '=', 'o.job_id')
                .whereRef('j.owner_id', '=', 'o.owner_id')
                .where('j.status', 'in', ['queued', 'running']),
            ),
          ),
        )
        .orderBy('o.created_at')
        .limit(limit);
      const removed = await transaction
        .deleteFrom('media_v1.article_frames as f')
        .using(orphans.as('expired'))
        .whereRef('f.owner_id', '=', 'expired.owner_id')
        .whereRef('f.id', '=', 'expired.id')
        .whereRef('f.job_id', '=', 'expired.job_id')
        .returning(['f.owner_id', 'f.id'])
        .execute();
      for (const { owner_id: owner, id } of removed) {
        const kept = await frameReference(transaction, owner, id);
        if (!kept) await rm(this.path(owner, id), { force: true });
      }
      return removed.length;
    });
  }
}
