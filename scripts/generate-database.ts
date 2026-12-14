import { generate, PostgresDialect } from 'kysely-codegen';
import { createDatabase } from '../packages/adapters/src/database.js';
import { applyMigrations } from '../packages/adapters/src/migrations.js';
import {
  lockDatabase,
  testDatabaseUrl,
  verifyDisposableDatabase,
} from '../test/support/database.js';

const url = testDatabaseUrl();
if (!url) throw new Error('Schema generation requires TEST_DATABASE_URL');
const database = createDatabase(url);
try {
  await verifyDisposableDatabase(database, url);
  const release = await lockDatabase(database);
  try {
    await applyMigrations(database);
    await generate({
      db: database,
      dialect: new PostgresDialect(),
      includePattern: 'media_v1.*',
      customImports: { Documents: './database-documents.js' },
      overrides: {
        columns: {
          'media_v1.jobs.data': "Documents['job']",
          'media_v1.processed_media.data': "Documents['media']",
          'media_v1.job_chunks.segments': "Documents['segments']",
          'media_v1.job_chunks.time_ranges': "Documents['timeRanges']",
          'media_v1.job_chunks.provenance': "Documents['provenance']",
        },
      },
      outFile: 'packages/adapters/src/database.generated.ts',
      verify: process.argv.includes('--verify'),
    });
  } finally {
    await release();
  }
} finally {
  await database.destroy();
}
