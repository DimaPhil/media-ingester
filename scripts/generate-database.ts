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
      includePattern: 'media_v2.*',
      customImports: { Documents: './database-documents.js' },
      overrides: {
        columns: {
          'media_v2.jobs.source_metadata': "Documents['metadata']",
          'media_v2.results.source_metadata': "Documents['metadata']",
          'media_v2.jobs.synthesis_draft': "Documents['synthesis']",
          'media_v2.jobs.article_draft': "Documents['article']",
          'media_v2.jobs.error_details': "Documents['errorDetails']",
          'media_v2.jobs.error_next_steps': "Documents['nextSteps']",
          'media_v2.job_chunks.output': "Documents['checkpoint']",
          'media_v2.evidence.transcript': "Documents['checkpoint']",
          'media_v2.results.output': "Documents['output']",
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
