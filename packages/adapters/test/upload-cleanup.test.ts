import { expect, it, vi } from 'vitest';
import type { Sql } from 'postgres';
import { PostgresUploadRetention, UploadCleanupError } from '../src/upload-retention.js';

/** Answers only the statements drain issues; the PostgreSQL suite covers the SQL itself. */
function fakeSql(candidates: { owner_id: string; upload_id: string }[]) {
  const query = async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.includes('SELECT owner_id, upload_id')) return candidates;
    if (text.includes('SELECT 1 FROM media_v1.upload_retention')) return [{}];
    return [];
  };
  return Object.assign(query, {
    begin: async (_isolation: string, run: (tx: typeof query) => Promise<unknown>) => run(query),
  }) as unknown as Sql;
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
    fakeSql([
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
    new PostgresUploadRetention(fakeSql([{ owner_id: 'o', upload_id: 'x' }]), {
      uploadMetadata: vi.fn(),
      removeUpload,
    }).drain(),
  ).rejects.toMatchObject({ code: undefined, causeName: 'UnknownError', failures: 1 });
});
