import { sql, type RawBuilder, type Selectable } from 'kysely';
import {
  evidenceSchema,
  LeaseLostError,
  MediaError,
  selectEvidence,
  type Evidence,
  type EvidenceKind,
  type JobRecord,
  type MediaIdentity,
} from '@media-ingest/sdk';
import type { Database, DatabaseTransaction } from './database.js';
import type { MediaV2Evidence } from './database.generated.js';
import { EVIDENCE_BLOB_LOCK } from './evidence-blobs.js';

type Header = Omit<JobRecord, 'chunks'>;
type EvidenceRow = Selectable<MediaV2Evidence>;

export async function ensureMedia(tx: DatabaseTransaction, job: Header, media: MediaIdentity) {
  const metadata = job.preparation ? JSON.stringify(job.preparation.details.inspection) : null;
  const row = await tx
    .insertInto('media_v2.media')
    .values({
      owner_id: job.ownerId,
      source_kind: job.request.source.kind,
      namespace: media.namespace,
      source_key: media.sourceKey,
      metadata,
    })
    .onConflict((conflict) =>
      conflict
        .columns(['owner_id', 'namespace', 'source_key'])
        .doUpdateSet({ metadata, updated_at: sql<Date>`clock_timestamp()` }),
    )
    .returning('id')
    .executeTakeFirstOrThrow();
  await tx
    .updateTable('media_v2.jobs')
    .set({ media_id: row.id })
    .where('owner_id', '=', job.ownerId)
    .where('id', '=', job.id)
    .execute();
  const size = job.preparation?.details.sizeBytes;
  if (size && job.sourceFingerprint && /^[a-f0-9]{64}$/.test(job.sourceFingerprint)) {
    await tx
      .insertInto('media_v2.artifacts')
      .values({
        owner_id: job.ownerId,
        media_id: row.id,
        role: 'acquired',
        rendition: 'source',
        sha256: job.sourceFingerprint,
        size_bytes: size,
        inspection: metadata,
        expires_at: sql<Date>`clock_timestamp() + interval '24 hours'`,
      })
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  }
  return row.id;
}

function document(row: EvidenceRow) {
  return {
    id: row.id,
    kind: row.kind,
    inputKey: row.input_key,
    outputDigest: row.output_digest,
    manifest: row.manifest,
    expiresAt: row.expires_at.getTime(),
    reusable: row.reusable,
  };
}
export function readEvidence(row: EvidenceRow): Evidence {
  return evidenceSchema.parse(document(row));
}

export async function findLiveEvidence(
  db: Database,
  owner: string,
  media: MediaIdentity,
  kind: EvidenceKind,
  inputKey: string,
  clock: RawBuilder<string>,
) {
  const row = await db
    .selectFrom('media_v2.evidence as evidence')
    .innerJoin('media_v2.media as media', 'media.id', 'evidence.media_id')
    .selectAll('evidence')
    .where('media.owner_id', '=', owner)
    .where('media.namespace', '=', media.namespace)
    .where('media.source_key', '=', media.sourceKey)
    .where('evidence.owner_id', '=', owner)
    .where('evidence.kind', '=', kind)
    .where('evidence.input_key', '=', inputKey)
    .where('evidence.is_current', '=', true)
    .where('evidence.expires_at', '>', sql<Date>`to_timestamp((${clock})::double precision / 1000)`)
    .executeTakeFirst();
  return row ? (evidenceSchema.safeParse(document(row)).data ?? null) : null;
}

async function publish(
  tx: DatabaseTransaction,
  owner: string,
  mediaId: string,
  evidence: Evidence,
  now: number,
) {
  const identity = { owner_id: owner, media_id: mediaId };
  const lifetime = { created_at: new Date(now), expires_at: new Date(evidence.expiresAt) };
  const inserted = await tx
    .insertInto('media_v2.evidence')
    .values({
      ...identity,
      ...lifetime,
      id: evidence.id,
      kind: evidence.kind,
      input_key: evidence.inputKey,
      output_digest: evidence.outputDigest,
      manifest: JSON.stringify(evidence.manifest),
      is_current: evidence.reusable,
      reusable: evidence.reusable,
    })
    .onConflict((conflict) => conflict.column('id').doNothing())
    .executeTakeFirstOrThrow();
  if (!inserted.numInsertedOrUpdatedRows)
    throw new MediaError('conflict', 'Evidence ID already exists');
  if (!evidence.manifest.blobs.length) return;
  await sql`select pg_advisory_xact_lock_shared(${EVIDENCE_BLOB_LOCK})`.execute(tx);
  const artifacts = await tx
    .insertInto('media_v2.artifacts')
    .values(
      evidence.manifest.blobs.map((blob) => ({
        ...identity,
        ...lifetime,
        role: evidence.kind === 'transcript' ? 'captions' : 'preview',
        rendition: `${evidence.kind}:${blob.ref}`,
        sha256: blob.sha256,
        size_bytes: blob.sizeBytes,
        blob_ref: blob.ref,
      })),
    )
    .returning('id')
    .execute();
  await tx
    .insertInto('media_v2.evidence_artifacts')
    .values(
      artifacts.map((artifact) => ({
        ...identity,
        evidence_id: evidence.id,
        artifact_id: artifact.id,
      })),
    )
    .execute();
}

export async function pinEvidence(
  tx: DatabaseTransaction,
  job: Header,
  mediaId: string | null,
  slot: string,
  candidate: Evidence,
  readClock: () => Promise<number>,
  replaceId?: string,
) {
  if (!slot || !job.preparation || !mediaId)
    throw new MediaError('invalid_state', 'Evidence requires preparation and a slot');
  await tx
    .selectFrom('media_v2.media')
    .select('id')
    .where('id', '=', mediaId)
    .where('owner_id', '=', job.ownerId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  const prior = await tx
    .selectFrom('media_v2.job_evidence as pin')
    .innerJoin('media_v2.evidence as evidence', 'pin.evidence_id', 'evidence.id')
    .selectAll('evidence')
    .where('pin.owner_id', '=', job.ownerId)
    .where('pin.job_id', '=', job.id)
    .where('pin.slot', '=', slot)
    .executeTakeFirst();
  const versions = await tx
    .selectFrom('media_v2.evidence')
    .selectAll()
    .where('owner_id', '=', job.ownerId)
    .where('media_id', '=', mediaId)
    .where('kind', '=', candidate.kind)
    .where('input_key', '=', candidate.inputKey)
    .where(({ or, eb }) => or([eb('is_current', '=', true), eb('id', '=', candidate.id)]))
    .forUpdate()
    .execute();
  const row = versions.find((version) => version.is_current);
  const observed = versions.find((version) => !version.is_current && version.reusable);
  const pinned = prior && readEvidence(prior);
  const current = row && evidenceSchema.safeParse(document(row)).data;
  const retired = observed && evidenceSchema.safeParse(document(observed)).data;
  const now = await readClock();
  if (job.leaseExpiresAt === null || job.leaseExpiresAt <= now) throw new LeaseLostError();
  const selected = selectEvidence(
    candidate,
    current,
    pinned,
    job.request.force ?? false,
    now,
    replaceId,
    retired,
  );
  if (selected === pinned) return selected;
  if (selected !== current && selected !== retired) {
    if (row && selected.reusable)
      await tx
        .updateTable('media_v2.evidence')
        .set({ is_current: false })
        .where('id', '=', row.id)
        .execute();
    await publish(tx, job.ownerId, mediaId, selected, now);
  }
  await tx
    .insertInto('media_v2.job_evidence')
    .values({
      owner_id: job.ownerId,
      media_id: mediaId,
      job_id: job.id,
      slot,
      evidence_id: selected.id,
    })
    .onConflict((conflict) =>
      conflict.columns(['job_id', 'slot']).doUpdateSet({ evidence_id: selected.id }),
    )
    .execute();
  job.interruptedAttempts = 0;
  return selected;
}

export async function sweepExpired(db: Database, clock: RawBuilder<string>) {
  return db.transaction().execute(async (tx) => {
    const cutoff = sql<Date>`to_timestamp((${clock})::double precision / 1000)`;
    const expired = tx
      .selectFrom('media_v2.evidence as evidence')
      .select('evidence.id')
      .where('evidence.expires_at', '<=', cutoff)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('media_v2.job_evidence as pin')
              .select('pin.evidence_id')
              .whereRef('pin.evidence_id', '=', 'evidence.id'),
          ),
        ),
      )
      .orderBy('expires_at')
      .limit(100)
      .forUpdate()
      .skipLocked();
    const evidence = await tx
      .deleteFrom('media_v2.evidence')
      .where('id', 'in', expired)
      .executeTakeFirstOrThrow();
    const orphans = tx
      .selectFrom('media_v2.artifacts as artifact')
      .select('artifact.id')
      .where('artifact.expires_at', '<=', cutoff)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('media_v2.evidence_artifacts as link')
              .select('link.artifact_id')
              .whereRef('link.artifact_id', '=', 'artifact.id'),
          ),
        ),
      )
      .orderBy('expires_at')
      .limit(1000)
      .forUpdate()
      .skipLocked();
    const artifacts = await tx
      .deleteFrom('media_v2.artifacts')
      .where('id', 'in', orphans)
      .executeTakeFirstOrThrow();
    return Number(evidence.numDeletedRows + artifacts.numDeletedRows);
  });
}
