import {
  applyMigrations,
  checkStoredDocuments,
  createDatabase,
  PostgresAuthStore,
} from '@media-ingest/adapters';
import { unreadableAuthEntries } from './auth/records.js';

const connection = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!connection) throw new Error('DATABASE_URL_UNPOOLED or DATABASE_URL is required');
const sql = createDatabase(connection, 1);
try {
  await applyMigrations(sql);
  console.log('Media schema is current');
  // Documents are validated on read, so a schema change without a backfill would fail later reads.
  const documents = await checkStoredDocuments(sql);
  console.log(
    documents.since
      ? `Document format unchanged: checked rows written since ${documents.since.toISOString()}`
      : 'Checked every stored document',
  );
  const failures = [
    ...documents.failures,
    ...unreadableAuthEntries(await new PostgresAuthStore(sql).entries()),
  ];
  if (failures.length) {
    console.error(
      `${failures.length} stored records cannot be read by this version; backfill them before starting it:`,
    );
    for (const failure of failures.slice(0, 20)) console.error(`- ${failure.slice(0, 500)}`);
    process.exitCode = 1;
  } else {
    console.log('Stored documents are readable');
  }
} finally {
  await sql.destroy();
}
