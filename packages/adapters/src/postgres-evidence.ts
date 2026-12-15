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
type EvidenceRow = Selectable<MediaV2Evidence> & { blobs: Evidence['manifest']['blobs'] };

export const evidenceBlobs = sql<EvidenceRow['blobs']>`(
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'ref', artifact.blob_ref, 'sha256', artifact.sha256, 'sizeBytes', artifact.size_bytes,
    'id', link.frame_id, 'atMs', link.at_ms
  )) order by link.ordinal), '[]'::jsonb)
  from media_v2.evidence_artifacts as link
  join media_v2.artifacts as artifact on artifact.id = link.artifact_id
  where link.evidence_id = evidence.id
)`.as('blobs');

export async function ensureMedia(tx: DatabaseTransaction, job: Header, media: MediaIdentity) {
  const row = await tx
    .insertInto('media_v2.media')
    .values({
      owner_id: job.ownerId,
      source_kind: job.request.source.kind,
      namespace: media.namespace,
      source_key: media.sourceKey,
    })
    .onConflict((conflict) =>
      conflict
        .columns(['owner_id', 'namespace', 'source_key'])
        .doUpdateSet({ updated_at: sql<Date>`clock_timestamp()` }),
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
    manifest: {
      version: row.version,
      ...(row.transcript === null ? {} : { transcript: row.transcript }),
      blobs: row.blobs,
    },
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
    .select(evidenceBlobs)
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
      version: evidence.manifest.version,
      transcript: evidence.manifest.transcript
        ? JSON.stringify(evidence.manifest.transcript)
        : null,
      is_current: evidence.reusable,
      reusable: evidence.reusable,
    })
    .onConflict((conflict) => conflict.column('id').doNothing())
    .executeTakeFirstOrThrow();
  if (!inserted.numInsertedOrUpdatedRows)
    throw new MediaError('conflict', 'Evidence ID already exists');
  if (!evidence.manifest.blobs.length) return;
  await sql`select pg_advisory_xact_lock_shared(${EVIDENCE_BLOB_LOCK})`.execute(tx);
  const key = (blob: { sha256: string; ref: string }) => `${blob.sha256}:${blob.ref}`;
  const unique = new Map(evidence.manifest.blobs.map((blob) => [key(blob), blob]));
  const role: 'captions' | 'preview' = evidence.kind === 'transcript' ? 'captions' : 'preview';
  const byKey = new Map<string, { id: string; size_bytes: string | number }>();
  for (const batch of batches(Array.from(unique.values()))) {
    const artifacts = await tx
      .insertInto('media_v2.artifacts')
      .values(
        batch.map((blob) => ({
          ...identity,
          ...lifetime,
          role,
          rendition: `${evidence.kind}:${blob.ref}`,
          sha256: blob.sha256,
          size_bytes: blob.sizeBytes,
          blob_ref: blob.ref,
        })),
      )
      .onConflict((conflict) =>
        conflict.columns(['owner_id', 'media_id', 'role', 'rendition', 'sha256']).doUpdateSet({
          expires_at: sql<Date>`greatest(artifacts.expires_at, excluded.expires_at)`,
        }),
      )
      .returning(['id', 'sha256', 'blob_ref', 'size_bytes'])
      .execute();
    for (const artifact of artifacts)
      byKey.set(`${artifact.sha256}:${artifact.blob_ref}`, artifact);
  }
  const links = evidence.manifest.blobs.map((blob, ordinal) => {
    const artifact = byKey.get(key(blob));
    if (!artifact || Number(artifact.size_bytes) !== blob.sizeBytes)
      throw new MediaError('conflict', 'Evidence artifact does not match blob');
    return {
      ...identity,
      evidence_id: evidence.id,
      artifact_id: artifact.id,
      ordinal,
      frame_id: blob.id ?? null,
      at_ms: blob.atMs ?? null,
    };
  });
  for (const batch of batches(links))
    await tx.insertInto('media_v2.evidence_artifacts').values(batch).execute();
}

// At most 10 bound parameters per row stays far below PostgreSQL's 65535-parameter limit.
function* batches<Item>(items: Item[], size = 1000) {
  for (let offset = 0; offset < items.length; offset += size)
    yield items.slice(offset, offset + size);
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
    .select(evidenceBlobs)
    .where('pin.owner_id', '=', job.ownerId)
    .where('pin.job_id', '=', job.id)
    .where('pin.slot', '=', slot)
    .executeTakeFirst();
  const versions = await tx
    .selectFrom('media_v2.evidence as evidence')
    .selectAll('evidence')
    .select(evidenceBlobs)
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
