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
      includePattern: 'media_v3.*',
      customImports: { Documents: './database-documents.js' },
      overrides: {
        columns: {
          'media_v3.jobs.request': "Documents['request']",
          'media_v3.jobs.settings': "Documents['settings']",
          'media_v3.jobs.preparation': "Documents['preparation']",
          'media_v3.jobs.planned_media': "Documents['details']",
          'media_v3.jobs.plan': "Documents['plan']",
          'media_v3.jobs.finalization': "Documents['finalization']",
          'media_v3.jobs.error': "Documents['error']",
          'media_v3.job_chunks.output': "Documents['checkpoint']",
          'media_v3.evidence.transcript': "Documents['transcript']",
          'media_v3.results.request': "Documents['resultRequest']",
          'media_v3.results.details': "Documents['details']",
          'media_v3.results.output': "Documents['output']",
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
