import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MediaError, type AdapterContext } from '@media-ingest/sdk';
import type { ResolvedSource, Source } from '@media-ingest/contracts';
import { safeName } from '../files.js';
import { publicUrl, safeFetchResponse, saveStream } from '../safe-fetch.js';
import { egressProxyEnv, withEgressProxy, type EgressProxySession } from '../egress-proxy.js';
import { classifyHttpResponse, discoverEmbeddedIframes, readBoundedText } from '../web-media.js';
import { YtDlpSourceRegistry } from '../source-registry.js';
import { mediaTooLarge } from '../source-errors.js';
import { DownloadSource, type DownloadOptions, type DownloadTarget } from './download.js';
import { clearSavedInfo, downloadYtDlpMedia, resolveYtDlpMedia } from './yt-dlp-runner.js';

interface HttpOptions extends DownloadOptions {
  allowWebExtraction?: boolean;
  ytDlpPath?: string;
  sites?: YtDlpSourceRegistry;
}

interface WebTarget {
  sourceUri: string;
  targetUrl: string;
  refererOrigin?: string;
  durationMs?: number;
}

const MiB = 1024 ** 2;
const targetFile = (directory: string) => join(directory, 'web-target.json');

async function clearWebTarget(directory: string) {
  await rm(targetFile(directory), { force: true });
  await clearSavedInfo(directory);
}

async function savedTarget(directory: string, sourceUri: string) {
  try {
    const target = JSON.parse(await readFile(targetFile(directory), 'utf8')) as WebTarget;
    if (target?.sourceUri === sourceUri && typeof target.targetUrl === 'string') return target;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw error;
  }
  return undefined;
}

function safeWebMetadata({ title, durationMs }: Awaited<ReturnType<typeof resolveYtDlpMedia>>) {
  const clean = title?.replace(/\s+/g, ' ').trim();
  // Generic extractors sometimes use a signed locator as their title or id.
  return {
    ...(clean && !/(?:\/\/|www\.|=|%[\da-f]{2}|\p{Cc})/iu.test(clean)
      ? { title: clean.slice(0, 200) }
      : {}),
    ...(durationMs ? { durationMs } : {}),
  };
}

function webInvocation(target: WebTarget, session: EgressProxySession, signal: AbortSignal) {
  return {
    uri: target.targetUrl,
    signal: AbortSignal.any([signal, session.signal]),
    envOverrides: egressProxyEnv(session.url),
    extraArgs: [
      '--use-extractors',
      'default',
      '--downloader',
      'native',
      '--no-exec',
      '--js-runtimes',
      'node',
      '--proxy',
      session.url,
      ...(target.refererOrigin ? ['--add-headers', 'Referer:' + target.refererOrigin] : []),
    ],
  };
}

function noMedia(error: unknown) {
  return error instanceof MediaError && error.details?.reason === 'no_media';
}

export class HttpSource extends DownloadSource<HttpOptions> {
  readonly kind = 'http';

  private guard(uri: string) {
    const url = URL.parse(uri);
    if (!url) throw new MediaError('invalid_input', 'Source URL must be absolute');
    if (!this.options.allowWebExtraction) return url;
    const hostname = url.hostname.replace(/\.$/, '');
    const registry = this.options.sites ?? new YtDlpSourceRegistry();
    const site = hostname && registry.sites.find((entry) => entry.hosts.includes(hostname));
    if (site)
      throw new MediaError(
        'invalid_input',
        `Use source kind '${site.id}' (or 'yt_dlp') for ${site.id} URLs`,
      );
    return url;
  }

  protected async resolveSource(source: Source, context: AdapterContext): Promise<ResolvedSource> {
    const url = this.guard(source.uri);
    const { signal } = context;
    const direct = { source, fileName: safeName(url.pathname), metadata: {} };
    const web = this.options.allowWebExtraction;
    if (web) await clearWebTarget(this.options.files.workspace(context));
    let head;
    try {
      head = await safeFetchResponse(source.uri, { signal, method: 'HEAD' });
    } catch (error) {
      if (!(error instanceof MediaError) || error.details?.httpStatus === undefined) throw error;
      // Presigned GETs may refuse HEAD. Only probe again for unsupported methods.
      if (!web || ![405, 501].includes(Number(error.details.httpStatus))) return direct;
    }
    const mimeType = head?.response.headers['content-type'];
    head?.response.resume();
    const kind = web && head ? classifyHttpResponse(mimeType, head.finalUrl) : 'direct';
    if (head && kind === 'direct') return { ...direct, ...(mimeType ? { mimeType } : {}) };
    if (head && kind === 'manifest') {
      this.guard(head.finalUrl);
      const { metadata } = await this.resolveWeb(source.uri, head.finalUrl, context);
      return { ...direct, metadata };
    }
    const result = await this.fetchSource(source.uri, context, head?.finalUrl);
    if ('target' in result) return { ...direct, metadata: result.metadata };
    result.response.destroy();
    return { ...direct, ...(result.mimeType ? { mimeType: result.mimeType } : {}) };
  }

  /** One GET serves method fallback, deferred discovery, and renewal of expired links. */
  private async fetchSource(sourceUri: string, context: AdapterContext, uri = sourceUri) {
    const { signal } = context;
    const { response, finalUrl } = await safeFetchResponse(uri, { signal, method: 'GET' });
    const mimeType = response.headers?.['content-type'];
    const kind = this.options.allowWebExtraction
      ? classifyHttpResponse(mimeType, finalUrl)
      : 'direct';
    if (kind === 'direct') return { response, mimeType };
    let html: string | undefined;
    try {
      this.guard(finalUrl);
      if (kind === 'html') html = (await readBoundedText(response, 2 * MiB, signal)).text;
    } finally {
      response.destroy();
    }
    return this.resolveWeb(sourceUri, finalUrl, context, html);
  }

  private async resolveWeb(
    sourceUri: string,
    finalUrl: string,
    context: AdapterContext,
    html?: string,
  ) {
    const workspace = this.options.files.workspace(context);
    const { signal } = context;
    await clearWebTarget(workspace);
    const { knownPlayers, otherEmbeds } = html
      ? discoverEmbeddedIframes(html, finalUrl)
      : { knownPlayers: [], otherEmbeds: [] };
    if (knownPlayers.length > 1)
      throw new MediaError(
        'invalid_input',
        'Page contains multiple embedded videos; pass a direct video or embed URL',
      );
    const iframe = knownPlayers[0] ?? (otherEmbeds.length === 1 ? otherEmbeds[0] : undefined);
    const extract = async (uri: string, refererOrigin?: string) => {
      const { url } = await publicUrl(uri);
      url.hash = '';
      const target: WebTarget = { sourceUri, targetUrl: url.href, refererOrigin };
      const data = await withEgressProxy(
        signal,
        (session) =>
          resolveYtDlpMedia({
            ...webInvocation(target, session, signal),
            workspace,
            binary: this.options.ytDlpPath ?? 'yt-dlp',
            timeoutMs: Math.min(45_000, this.deadlineMs),
            rejectLive: true,
          }),
        { maxTransferBytes: 16 * MiB },
      );
      target.durationMs = data.durationMs;
      const path = targetFile(workspace);
      await writeFile(path + '.tmp', JSON.stringify(target), { mode: 0o600 });
      await rename(path + '.tmp', path);
      return { target, metadata: safeWebMetadata(data) };
    };
    try {
      return await extract(finalUrl);
    } catch (error) {
      if (
        signal.aborted ||
        !iframe ||
        !(error instanceof MediaError) ||
        !(
          noMedia(error) ||
          error.code === 'source_unavailable' ||
          error.details?.httpStatus === 403
        )
      )
        throw error;
      await clearWebTarget(workspace);
      try {
        return await extract(iframe, new URL(finalUrl).origin + '/');
      } catch (fallback) {
        if (!signal.aborted && noMedia(fallback) && !noMedia(error)) throw error;
        throw fallback;
      }
    }
  }

  protected async download(
    { source }: ResolvedSource,
    context: AdapterContext,
    target: DownloadTarget,
  ) {
    const { uri } = source;
    this.guard(uri);
    const { signal } = context;
    const { directory, maxBytes } = target;
    let web = this.options.allowWebExtraction ? await savedTarget(directory, uri) : undefined;
    if (!web) {
      const result = await this.fetchSource(uri, context);
      if ('response' in result) return saveStream(result.response, target.path, maxBytes, signal);
      web = result.target;
    }
    // Count both attempts together, allowing bounded TLS and manifest overhead.
    const maxTransferBytes =
      maxBytes + Math.min(64 * MiB, Math.max(4 * MiB, Math.ceil(maxBytes * 0.1)));
    return withEgressProxy(
      signal,
      async (session) => {
        const download = async (item: WebTarget, refresh: boolean): Promise<string> => {
          await publicUrl(item.targetUrl);
          return downloadYtDlpMedia({
            ...target,
            ...webInvocation(item, session, signal),
            binary: this.options.ytDlpPath ?? 'yt-dlp',
            timeoutMs: this.deadlineMs,
            concurrentFragments: 4,
            durationMs: item.durationMs,
            onRefresh: async (error) => {
              if (!refresh || session.policyDenied || session.transferExceeded) throw error;
              await clearWebTarget(directory);
              const result = await this.fetchSource(uri, context);
              if ('response' in result) {
                result.response.destroy();
                throw error;
              }
              return download(result.target, false);
            },
          });
        };
        return download(web, true);
      },
      { maxTransferBytes },
    ).catch((error: unknown) => {
      if (!signal.aborted && error instanceof MediaError && error.code === 'media_too_large')
        throw mediaTooLarge(maxBytes);
      throw error;
    });
  }
}
