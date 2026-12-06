import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Sql } from 'postgres';
import { MediaError } from '@media-ingest/sdk';

/** Days a frame without a retained result is kept, counted from its last render. */
export const ORPHAN_FRAME_DAYS = 30;
/** Serializes writes and removal so a removed file is never one a concurrent job just stored. */
const FRAME_LOCK = 716385902;
const frameId = /^[0-9a-f]{64}$/;
const ownerId = /^[a-zA-Z0-9_-]{1,100}$/;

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
    private readonly sql: Sql,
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
    await this.sql.begin(async (transaction) => {
      await transaction`SELECT pg_advisory_xact_lock(${FRAME_LOCK})`;
      // A new render of an old orphan restarts its retention period.
      await transaction`INSERT INTO media_v1.article_frames (owner_id, id, job_id, bytes)
        VALUES (${owner}, ${id}, ${jobId}, ${bytes.length})
        ON CONFLICT (owner_id, id, job_id) DO UPDATE SET created_at = clock_timestamp()`;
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
    const [row] = await this.sql`
      SELECT 1 FROM media_v1.article_frames WHERE owner_id=${owner} AND id=${id} LIMIT 1`;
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
    return this.sql.begin(async (transaction) => {
      await transaction`SELECT pg_advisory_xact_lock(${FRAME_LOCK})`;
      const removed = await transaction<{ owner_id: string; id: string }[]>`
        DELETE FROM media_v1.article_frames f
        WHERE (f.owner_id, f.id, f.job_id) IN (
          SELECT o.owner_id, o.id, o.job_id FROM media_v1.article_frames o
          WHERE o.created_at < clock_timestamp() - make_interval(days => ${ORPHAN_FRAME_DAYS})
            AND NOT EXISTS (
              SELECT 1 FROM media_v1.processed_media p
              WHERE p.id = o.job_id AND p.owner_id = o.owner_id
            )
            -- A queued or running job may still complete with this frame.
            AND NOT EXISTS (
              SELECT 1 FROM media_v1.jobs j
              WHERE j.id = o.job_id AND j.owner_id = o.owner_id
                AND j.status IN ('queued', 'running')
            )
          ORDER BY o.created_at LIMIT ${limit}
        )
        RETURNING f.owner_id, f.id`;
      for (const { owner_id: owner, id } of removed) {
        const [kept] = await transaction`
          SELECT 1 FROM media_v1.article_frames WHERE owner_id=${owner} AND id=${id} LIMIT 1`;
        if (!kept) await rm(this.path(owner, id), { force: true });
      }
      return removed.length;
    });
  }
}
