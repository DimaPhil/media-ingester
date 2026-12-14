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
          'media_v2.media.metadata': "Documents['inspection']",
          'media_v2.artifacts.inspection': "Documents['inspection']",
          'media_v2.evidence.manifest': "Documents['manifest']",
          'media_v2.jobs.request': "Documents['request']",
          'media_v2.jobs.settings': "Documents['settings']",
          'media_v2.jobs.preparation': "Documents['preparation']",
          'media_v2.jobs.planned_media': "Documents['details']",
          'media_v2.jobs.plan': "Documents['plan']",
          'media_v2.jobs.finalization': "Documents['finalization']",
          'media_v2.jobs.error': "Documents['error']",
          'media_v2.job_chunks.output': "Documents['checkpoint']",
          'media_v2.results.evidence_digests': "Documents['digests']",
          'media_v2.results.request': "Documents['request']",
          'media_v2.results.details': "Documents['details']",
          'media_v2.results.output': "Documents['output']",
          'media_v2.results.provenance': "Documents['provenance']",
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
