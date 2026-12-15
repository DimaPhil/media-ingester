import type { JobResult } from '@media-ingest/contracts';
import { expressionBuilder, sql } from 'kysely';
import { jsonBuildObject } from 'kysely/helpers/postgres';
import type { DB } from './database.generated.js';
import type { DatabaseTransaction } from './database.js';

type Provenance = NonNullable<JobResult['provenance']>;

// 3 bound parameters per row stays far below PostgreSQL's 65535-parameter limit.
const DIGEST_BATCH = 1000;

export async function saveReceipt(
  transaction: DatabaseTransaction,
  id: string,
  provenance: JobResult['provenance'],
) {
  if (!provenance) return;
  const speech = provenance.transcription;
  const caption = speech?.provider === 'youtube' ? speech : undefined;
  await transaction
    .insertInto('media_v2.result_receipts')
    .values({
      result_id: id,
      provider: speech?.provider ?? null,
      protocol: speech?.provider === 'codex' ? speech.protocol : null,
      engine: speech?.provider === 'local' ? speech.engine : null,
      model: speech && 'model' in speech ? speech.model : null,
      track_kind: caption?.trackKind ?? null,
      language: caption?.language ?? null,
      format: caption?.format ?? null,
      sha256: caption?.sha256 ?? null,
      parser_version: caption?.parserVersion ?? null,
      fallback_reason: provenance.fallbackReason ?? null,
      mode: provenance.mode ?? null,
      reused: provenance.reused ?? null,
      strategy: provenance.visuals?.strategy ?? null,
      visual_count: provenance.visuals?.count ?? null,
      visual_version: provenance.visuals?.version ?? null,
      frame_interval_ms: provenance.frameIntervalMs ?? null,
      has_evidence_digests: provenance.evidenceDigests !== undefined,
    })
    .execute();
  const digests = provenance.evidenceDigests ?? [];
  for (let offset = 0; offset < digests.length; offset += DIGEST_BATCH) {
    await transaction
      .insertInto('media_v2.receipt_digests')
      .values(
        digests
          .slice(offset, offset + DIGEST_BATCH)
          .map((digest, index) => ({ result_id: id, ordinal: offset + index, digest })),
      )
      .execute();
  }
}

export function receiptProjection() {
  const builder = expressionBuilder<DB & { results: DB['media_v2.results'] }, 'results'>();
  return [
    builder
      .selectFrom('media_v2.result_receipts as receipt')
      .whereRef('receipt.result_id', '=', 'results.id')
      .select(({ ref, selectFrom }) => {
        const digests = selectFrom('media_v2.receipt_digests as item')
          .select('item.digest')
          .whereRef('item.result_id', '=', 'receipt.result_id')
          .orderBy('item.ordinal');
        const common = jsonBuildObject({
          fallbackReason: ref('receipt.fallback_reason'),
          mode: ref('receipt.mode'),
          reused: ref('receipt.reused'),
          frameIntervalMs: ref('receipt.frame_interval_ms'),
          evidenceDigests: sql`case when ${ref('receipt.has_evidence_digests')} then array${digests} end`,
          visuals: sql`case when ${ref('receipt.strategy')} is not null then ${jsonBuildObject({
            strategy: ref('receipt.strategy'),
            count: ref('receipt.visual_count'),
            version: ref('receipt.visual_version'),
          })} end`,
        });
        const speech = jsonBuildObject({
          provider: ref('receipt.provider'),
          protocol: ref('receipt.protocol'),
          engine: ref('receipt.engine'),
          model: ref('receipt.model'),
          trackKind: ref('receipt.track_kind'),
          language: ref('receipt.language'),
          format: ref('receipt.format'),
          sha256: ref('receipt.sha256'),
          parserVersion: ref('receipt.parser_version'),
        });
        return sql<Provenance>`jsonb_strip_nulls(${common}::jsonb) || case
        when ${ref('receipt.provider')} is null then '{}'::jsonb
        else jsonb_build_object('transcription', jsonb_strip_nulls(${speech}::jsonb) ||
          case when ${ref('receipt.provider')} = 'codex' then '{"model":null}'::jsonb else '{}'::jsonb end)
        end`.as('value');
      })
      .as('provenance'),
  ];
}
