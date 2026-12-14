import type { Database } from './database.js';
import {
  initialDefaults,
  processingDefaultsSchema,
  type ProcessingDefaults,
} from '@media-ingest/contracts';
import type { DefaultsStore } from '@media-ingest/sdk';

export class PostgresDefaults implements DefaultsStore {
  constructor(private readonly database: Database) {}

  async read() {
    const row = await this.database
      .selectFrom('media_v1.processing_defaults')
      .select(['transcription', 'understanding', 'article'])
      .executeTakeFirst();
    return row ? processingDefaultsSchema.parse(row) : initialDefaults;
  }

  async save({ transcription, understanding, article }: ProcessingDefaults) {
    const values = { transcription, understanding, article };
    await this.database
      .insertInto('media_v1.processing_defaults')
      .values(values)
      .onConflict((conflict) => conflict.column('singleton').doUpdateSet(values))
      .execute();
  }
}
