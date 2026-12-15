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
import type { MediaV3Evidence } from './database.generated.js';
import { EVIDENCE_BLOB_LOCK } from './evidence-blobs.js';

type Header = Omit<JobRecord, 'chunks'>;
type EvidenceRow = Selectable<MediaV3Evidence> & { blobs: Evidence['manifest']['blobs'] };

export const evidenceBlobs = sql<EvidenceRow['blobs']>`(
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'ref', blob.blob_ref, 'sha256', blob.sha256, 'sizeBytes', blob.size_bytes,
    'id', blob.frame_id, 'atMs', blob.at_ms
  )) order by blob.ordinal), '[]'::jsonb)
  from media_v3.evidence_blobs as blob
  where blob.evidence_id = evidence.id
)`.as('blobs');

export async function ensureMedia(tx: DatabaseTransaction, job: Header, media: MediaIdentity) {
  const identity = {
    owner_id: job.ownerId,
    namespace: media.namespace,
    source_key: media.sourceKey,
  };
  // A conflicting insert waits for the other transaction; this statement then reads its row.
  const row =
    (await tx
      .insertInto('media_v3.media')
      .values(identity)
      .onConflict((conflict) =>
        conflict.columns(['owner_id', 'namespace', 'source_key']).doNothing(),
      )
      .returning('id')
      .executeTakeFirst()) ??
    (await tx
      .selectFrom('media_v3.media')
      .select('id')
      .where('owner_id', '=', identity.owner_id)
      .where('namespace', '=', identity.namespace)
      .where('source_key', '=', identity.source_key)
      .executeTakeFirstOrThrow());
  await tx
    .updateTable('media_v3.jobs')
    .set({ media_id: row.id })
    .where('owner_id', '=', job.ownerId)
    .where('id', '=', job.id)
    .execute();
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
    .selectFrom('media_v3.evidence as evidence')
    .innerJoin('media_v3.media as media', 'media.id', 'evidence.media_id')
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
) {
  const inserted = await tx
    .insertInto('media_v3.evidence')
    .values({
      owner_id: owner,
      media_id: mediaId,
      expires_at: new Date(evidence.expiresAt),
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
  // Shared with other publishers, exclusive with the file sweep: referenced files survive it.
  await sql`select pg_advisory_xact_lock_shared(${EVIDENCE_BLOB_LOCK})`.execute(tx);
  const blobs = evidence.manifest.blobs.map((blob, ordinal) => ({
    evidence_id: evidence.id,
    ordinal,
    blob_ref: blob.ref,
    sha256: blob.sha256,
    size_bytes: blob.sizeBytes,
    frame_id: blob.id ?? null,
    at_ms: blob.atMs ?? null,
  }));
  for (const batch of batches(blobs))
    await tx.insertInto('media_v3.evidence_blobs').values(batch).execute();
}

// At most 7 bound parameters per row stays far below PostgreSQL's 65535-parameter limit.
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
    .selectFrom('media_v3.media')
    .select('id')
    .where('id', '=', mediaId)
    .where('owner_id', '=', job.ownerId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  const prior = await tx
    .selectFrom('media_v3.job_evidence as pin')
    .innerJoin('media_v3.evidence as evidence', 'pin.evidence_id', 'evidence.id')
    .selectAll('evidence')
    .select(evidenceBlobs)
    .where('pin.owner_id', '=', job.ownerId)
    .where('pin.job_id', '=', job.id)
    .where('pin.slot', '=', slot)
    .executeTakeFirst();
  const versions = await tx
    .selectFrom('media_v3.evidence as evidence')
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
        .updateTable('media_v3.evidence')
        .set({ is_current: false })
        .where('id', '=', row.id)
        .execute();
    await publish(tx, job.ownerId, mediaId, selected);
  }
  await tx
    .insertInto('media_v3.job_evidence')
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
      .selectFrom('media_v3.evidence as evidence')
      .select('evidence.id')
      .where('evidence.expires_at', '<=', cutoff)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('media_v3.job_evidence as pin')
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
      .deleteFrom('media_v3.evidence')
      .where('id', 'in', expired)
      .executeTakeFirstOrThrow();
    return Number(evidence.numDeletedRows);
  });
}
