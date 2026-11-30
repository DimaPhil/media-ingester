import { MediaError, type AdapterContext } from '@media-ingest/sdk';
import type { ResolvedSource, Source } from '@media-ingest/contracts';
import { safeName } from '../files.js';
import { safeRequest, saveStream } from '../safe-fetch.js';
import { DownloadSource, type DownloadTarget } from './download.js';

export class HttpSource extends DownloadSource {
  readonly kind = 'http';
  /**
   * HEAD only refines the MIME type. Presigned URLs are signed for GET and some servers refuse
   * HEAD, so an HTTP status here leaves the type unknown and the download decides.
   */
  protected async resolveSource(source: Source, { signal }: AdapterContext) {
    let mimeType: string | undefined;
    try {
      const response = await safeRequest(source.uri, { signal, method: 'HEAD' });
      response.resume();
      mimeType = response.headers['content-type'];
    } catch (error) {
      if (!(error instanceof MediaError) || error.details?.httpStatus === undefined) throw error;
    }
    return {
      source,
      fileName: safeName(new URL(source.uri).pathname),
      ...(mimeType ? { mimeType } : {}),
      metadata: {},
    };
  }
  protected async download(
    { source }: ResolvedSource,
    { signal }: AdapterContext,
    { path, maxBytes }: DownloadTarget,
  ) {
    await saveStream(await safeRequest(source.uri, { signal }), path, maxBytes, signal);
    return path;
  }
}
