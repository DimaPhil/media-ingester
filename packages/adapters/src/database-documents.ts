import type {
  JobError,
  JobResult,
  MediaRequest,
  ProcessedMediaDetails,
} from '@media-ingest/contracts';
import type {
  Chunk,
  ChunkOutput,
  Finalization,
  PlanSettings,
  Preparation,
} from '@media-ingest/sdk';
import type { JSONColumnType } from 'kysely';

/** Whole documents stored as JSONB. Reads are validated by the SDK and contract schemas. */
export interface Documents {
  request: JSONColumnType<MediaRequest>;
  resultRequest: JSONColumnType<MediaRequest>;
  settings: JSONColumnType<PlanSettings> | null;
  preparation: JSONColumnType<Preparation> | null;
  details: JSONColumnType<ProcessedMediaDetails> | null;
  plan: JSONColumnType<Chunk[]> | null;
  finalization: JSONColumnType<Finalization> | null;
  error: JSONColumnType<JobError> | null;
  checkpoint: JSONColumnType<ChunkOutput>;
  transcript: JSONColumnType<ChunkOutput> | null;
  output: JSONColumnType<JobResult>;
}
