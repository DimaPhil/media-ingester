import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { MediaError, type EvidenceBlobs } from '@media-ingest/sdk';
import { sql } from 'kysely';
import type { Database } from './database.js';

export const EVIDENCE_BLOB_LOCK = 716385903;
const orphanAgeMs = 24 * 60 * 60 * 1000;
const ownerPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const reference =
  /^([a-f0-9]{64})\.([1-9][0-9]{0,14})\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

function missing(error: unknown): undefined {
  if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
}

export class NodeEvidenceBlobs implements EvidenceBlobs {
  private readonly root: string;

  constructor(workRoot: string) {
    this.root = resolve(workRoot, 'evidence');
  }

  private async hasRoot(): Promise<boolean> {
    const info = await lstat(this.root).catch(missing);
    if (!info) return false;
    if (!info.isDirectory()) throw new MediaError('storage_error', 'Invalid evidence root', true);
    return true;
  }

  async put(ownerId: string, bytes: Uint8Array): Promise<string> {
    if (!ownerPattern.test(ownerId))
      throw new MediaError('invalid_input', 'Invalid evidence owner');
    if (!bytes.length) throw new MediaError('invalid_media', 'Empty evidence file');
    const directory = join(this.root, ownerId);
    const ref = `${digest(bytes)}.${bytes.length}.${randomUUID()}`;
    const path = join(directory, ref);
    const temporary = `${path}.tmp`;
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      if (!(await this.hasRoot())) throw new Error('Missing evidence root');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid evidence directory');
      try {
        await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
      return ref;
    } catch {
      throw new MediaError('storage_error', 'Could not store evidence', true);
    }
  }

  async get(ownerId: string, ref: string): Promise<Uint8Array | null> {
    const match = reference.exec(ref);
    if (!ownerPattern.test(ownerId) || !match) return null;
    try {
      if (!(await this.hasRoot())) return null;
      const directory = join(this.root, ownerId);
      if (!(await lstat(directory).catch(missing))?.isDirectory()) return null;
      const file = await open(
        join(directory, ref),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      ).catch(missing);
      if (!file) return null;
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size !== Number(match[2])) return null;
        const bytes = await file.readFile();
        return bytes.length === info.size && digest(bytes) === match[1] ? bytes : null;
      } finally {
        await file.close();
      }
    } catch {
      throw new MediaError('storage_error', 'Could not read evidence', true);
    }
  }

  async sweep(db: Database): Promise<number> {
    const cutoff = Date.now() - orphanAgeMs;
    if (!(await this.hasRoot())) return 0;
    const owners = await opendir(this.root);
    let removed = 0;
    for await (const owner of owners) {
      if (!owner.isDirectory() || !ownerPattern.test(owner.name)) continue;
      const directory = join(this.root, owner.name);
      const batch: string[] = [];
      for await (const entry of await opendir(directory)) {
        if (!entry.isFile() || !reference.test(entry.name.replace(/\.tmp$/, ''))) continue;
        const info = await lstat(join(directory, entry.name)).catch(missing);
        if (!info || info.mtimeMs > cutoff) continue;
        batch.push(entry.name);
        if (batch.length === 100)
          removed += await this.removeOrphans(db, owner.name, batch.splice(0));
      }
      if (batch.length) removed += await this.removeOrphans(db, owner.name, batch);
    }
    return removed;
  }

  private removeOrphans(db: Database, owner: string, names: string[]) {
    return db
      .transaction()
      .setIsolationLevel('read committed')
      .execute(async (tx) => {
        await sql`SELECT pg_advisory_xact_lock(${EVIDENCE_BLOB_LOCK})`.execute(tx);
        const retained = await tx
          .selectFrom('media_v3.evidence_blobs as blob')
          .innerJoin('media_v3.evidence as evidence', 'evidence.id', 'blob.evidence_id')
          .select('blob.blob_ref')
          .where('evidence.owner_id', '=', owner)
          .where('blob.blob_ref', 'in', names)
          .execute();
        const keep = new Set(retained.map((row) => row.blob_ref));
        let removed = 0;
        for (const name of names) {
          if (keep.has(name)) continue;
          const deleted = await unlink(join(this.root, owner, name)).then(() => true, missing);
          if (deleted) removed++;
        }
        return removed;
      });
  }
}
