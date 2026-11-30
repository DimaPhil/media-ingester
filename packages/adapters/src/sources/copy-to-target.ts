import { copyFile, stat } from 'node:fs/promises';
import { mediaTooLarge } from '../source-errors.js';
import type { DownloadTarget } from './download.js';

export async function copyToTarget(
  origin: string,
  { path, maxBytes }: DownloadTarget,
): Promise<string> {
  if ((await stat(origin)).size > maxBytes) throw mediaTooLarge(maxBytes);
  await copyFile(origin, path);
  return path;
}
