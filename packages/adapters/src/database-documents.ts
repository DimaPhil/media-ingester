import type { JSONColumnType } from 'kysely';
import type { ProcessedMedia } from '@media-ingest/contracts';
import type { ChunkOutput, JobRecord } from '@media-ingest/sdk';

export interface Documents {
  job: JSONColumnType<Omit<JobRecord, 'chunks'>>;
  media: JSONColumnType<ProcessedMedia>;
  segments: JSONColumnType<ChunkOutput['segments']>;
  timeRanges: JSONColumnType<ChunkOutput['timeRanges']>;
  provenance: JSONColumnType<NonNullable<ChunkOutput['provenance']>> | null;
}
