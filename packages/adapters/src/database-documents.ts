import type { JobError, JobResult } from '@media-ingest/contracts';
import type { ChunkOutput, Finalization } from '@media-ingest/sdk';
import type { JSONColumnType } from 'kysely';

type ResultOutput<Result> = Result extends unknown ? Omit<Result, 'provenance'> : never;

export interface Documents {
  metadata: JSONColumnType<Record<string, unknown>> | null;
  synthesis: JSONColumnType<NonNullable<Finalization['synthesis']>> | null;
  article: JSONColumnType<NonNullable<Finalization['article']>> | null;
  errorDetails: JSONColumnType<NonNullable<JobError['details']>> | null;
  nextSteps: JSONColumnType<NonNullable<JobError['nextSteps']>> | null;
  checkpoint: JSONColumnType<ChunkOutput> | null;
  output: JSONColumnType<ResultOutput<JobResult>>;
}
