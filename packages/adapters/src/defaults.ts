import type { Sql } from 'postgres';
import {
  initialDefaults,
  processingDefaultsSchema,
  type ProcessingDefaults,
} from '@media-ingest/contracts';
import type { DefaultsStore } from '@media-ingest/sdk';

export class PostgresDefaults implements DefaultsStore {
  constructor(private readonly sql: Sql) {}

  async read() {
    const [row] = await this
      .sql`SELECT transcription, understanding, article FROM media_v1.processing_defaults`;
    return row ? processingDefaultsSchema.parse(row) : initialDefaults;
  }

  async save({ transcription, understanding, article }: ProcessingDefaults) {
    await this.sql`INSERT INTO media_v1.processing_defaults (transcription, understanding, article)
      VALUES (${transcription}, ${understanding}, ${article}) ON CONFLICT (singleton) DO UPDATE SET
      transcription = excluded.transcription, understanding = excluded.understanding, article = excluded.article`;
  }
}
