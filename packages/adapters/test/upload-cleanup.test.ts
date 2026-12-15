import { expect, it, vi } from 'vitest';
import { Kysely, PostgresDialect } from 'kysely';
import type { Database } from '../src/database.js';
import { PostgresUploadRetention, UploadCleanupError } from '../src/upload-retention.js';

/** Answers only the statements drain issues; the PostgreSQL suite covers the SQL itself. */
function fakeDatabase(candidates: { owner_id: string; upload_id: string }[]): Database {
  const query = vi
    .fn()
    .mockResolvedValueOnce({ rows: candidates })
    .mockResolvedValue({ rows: [{}] });
  return new Kysely({
    log(event) {
      if (event.query.sql.includes('upload_retention'))
        expect(event.query.sql).toContain('media_v3');
    },
    dialect: new PostgresDialect({
      pool: {
        options: {},
        connect: async () => ({ query, release: vi.fn() }),
        end: vi.fn(),
      },
    }),
  });
}

it('keeps the system error code of a failed removal without its private path', async () => {
  const removeUpload = vi
    .fn()
    .mockRejectedValueOnce(
      Object.assign(new Error("EACCES: permission denied, rename '/data/uploads/owner/id'"), {
        code: 'EACCES',
      }),
    )
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('second failure'));
  const retention = new PostgresUploadRetention(
    fakeDatabase([
      { owner_id: 'owner', upload_id: 'a' },
      { owner_id: 'owner', upload_id: 'b' },
      { owner_id: 'owner', upload_id: 'c' },
    ]),
    { uploadMetadata: vi.fn(), removeUpload },
  );
  const failure = await retention.drain().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(UploadCleanupError);
  expect(failure).toMatchObject({
    name: 'UploadCleanupError',
    code: 'EACCES',
    failures: 2,
    causeName: 'Error',
  });
  expect(String((failure as Error).message)).not.toContain('/data');
  expect(JSON.stringify(failure)).not.toContain('/data');
  removeUpload.mockRejectedValueOnce('not an error');
  await expect(
    new PostgresUploadRetention(fakeDatabase([{ owner_id: 'o', upload_id: 'x' }]), {
      uploadMetadata: vi.fn(),
      removeUpload,
    }).drain(),
  ).rejects.toMatchObject({ code: undefined, causeName: 'UnknownError', failures: 1 });
});
