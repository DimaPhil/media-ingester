import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { removeStaleWorkspaces } from '../src/files.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('removes attempt workspaces and old subscription temp dirs that no live attempt owns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sweep-'));
  roots.push(root);
  const workRoot = join(root, 'media');
  const tmpRoot = join(root, 'tmp');
  const outside = join(root, 'outside');
  const attempt = (owner: string, job: string, n: string) => join(workRoot, 'jobs', owner, job, n);
  for (const path of [
    attempt('owner', 'crashed', '1'),
    attempt('owner', 'crashed', '2'),
    attempt('owner', 'running', '3'),
    attempt('other', 'done', '1'),
    join(workRoot, 'uploads', 'owner', 'kept'),
    join(tmpRoot, 'media-codex-audio-old'),
    join(tmpRoot, 'media-understanding-fresh'),
    join(tmpRoot, 'unrelated-old'),
    outside,
  ])
    await mkdir(path, { recursive: true });
  await writeFile(join(attempt('owner', 'crashed', '1'), 'source-media'), 'bytes');
  await writeFile(join(outside, 'keep'), 'never followed');
  await mkdir(join(workRoot, 'jobs', 'owner', 'linked'), { recursive: true });
  await symlink(outside, join(workRoot, 'jobs', 'owner', 'linked', '1'));
  const old = new Date(Date.now() - 7 * 60 * 60_000);
  for (const name of ['media-codex-audio-old', 'unrelated-old'])
    await utimes(join(tmpRoot, name), old, old);

  const isLive = vi.fn(
    ({ jobId, attempt }: { jobId: string; attempt: number }) =>
      jobId === 'running' && attempt === 3,
  );
  expect(await removeStaleWorkspaces({ workRoot, isLive, tmpRoot })).toEqual({
    attempts: 3,
    temporary: 1,
  });
  expect(isLive).toHaveBeenCalledWith({ ownerId: 'owner', jobId: 'running', attempt: 3 });
  expect(await readdir(join(workRoot, 'jobs', 'owner'))).toEqual(
    expect.arrayContaining(['running', 'linked']),
  );
  expect(await readdir(join(workRoot, 'jobs', 'owner'))).not.toContain('crashed');
  expect(await readdir(join(workRoot, 'jobs', 'other'))).toEqual([]);
  expect(await readdir(join(workRoot, 'uploads', 'owner'))).toEqual(['kept']);
  expect(await readdir(outside)).toEqual(['keep']);
  expect((await readdir(tmpRoot)).sort()).toEqual(['media-understanding-fresh', 'unrelated-old']);
  // A fresh volume has nothing to sweep.
  expect(
    await removeStaleWorkspaces({
      workRoot: join(root, 'empty'),
      isLive,
      tmpRoot: join(root, 'none'),
    }),
  ).toEqual({ attempts: 0, temporary: 0 });
});
