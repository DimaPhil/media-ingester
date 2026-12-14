import type { JSONColumnType } from 'kysely';
import type {
  JobError,
  JobResult,
  MediaRequest,
  ProcessedMediaDetails,
} from '@media-ingest/contracts';
import type {
  Chunk,
  ChunkOutput,
  EvidenceManifest,
  Finalization,
  PlanSettings,
  Preparation,
} from '@media-ingest/sdk';

export interface Documents {
  inspection: JSONColumnType<ProcessedMediaDetails['inspection']> | null;
  manifest: JSONColumnType<EvidenceManifest>;
  request: JSONColumnType<MediaRequest>;
  settings: JSONColumnType<PlanSettings> | null;
  preparation: JSONColumnType<Preparation> | null;
  details: JSONColumnType<ProcessedMediaDetails> | null;
  plan: JSONColumnType<Chunk[]> | null;
  finalization: JSONColumnType<Finalization> | null;
  error: JSONColumnType<JobError> | null;
  checkpoint: JSONColumnType<ChunkOutput>;
  digests: JSONColumnType<Record<string, string>>;
  output: JSONColumnType<JobResult>;
  provenance: JSONColumnType<NonNullable<JobResult['provenance']>> | null;
}
