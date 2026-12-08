import { stat } from 'node:fs/promises';
import type { ResolvedSource, Source } from '@media-ingest/contracts';
import { MediaError, type AdapterContext } from '@media-ingest/sdk';
import { safeName } from '../files.js';
import { DownloadSource, type DownloadTarget } from './download.js';
import { copyToTarget } from './copy-to-target.js';

export class LocalFileSource extends DownloadSource {
  readonly kind = 'local_file';

  protected async resolveSource(source: Source) {
    const info = await stat(source.uri).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        throw new MediaError('source_not_found', 'Local source file does not exist');
      throw error;
    });
    if (!info.isFile())
      throw new MediaError('invalid_source', 'Local source must be a regular file');
    return { source, fileName: safeName(source.uri), metadata: { size: info.size } };
  }

  protected download({ source }: ResolvedSource, _context: AdapterContext, target: DownloadTarget) {
    // Copy, never move: attempt cleanup deletes the workspace and must not touch the caller's file.
    return copyToTarget(source.uri, target);
  }
}
