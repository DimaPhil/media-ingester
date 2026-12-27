import { MediaError, type AdapterContext } from '@media-ingest/sdk';
import type { Source, ResolvedSource } from '@media-ingest/contracts';
import { safeName } from '../files.js';
import {
  sourceUrl,
  checkedFetch,
  queuedFetch,
  saveResponse,
  serviceJson,
  type ProblemClassifier,
} from './service-http.js';
import { DownloadSource, type DownloadOptions, type DownloadTarget } from './download.js';

export function telegramReference(uri: string): { chat: string; message: number } {
  const url = sourceUrl(uri);
  if (url.protocol === 'tg:') {
    const ref = /^tg:\/\/chat\/(-?[1-9]\d*)\/([1-9]\d*)\/?$/.exec(uri);
    if (!ref || !Number.isSafeInteger(Number(ref[2])))
      throw new MediaError('invalid_input', 'Expected tg://chat/<chat-id>/<message-id>');
    return { chat: ref[1]!, message: Number(ref[2]) };
  }
  if (
    url.protocol !== 'https:' ||
    !['t.me', 'telegram.me'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.port
  )
    throw new MediaError('invalid_input', 'Invalid Telegram URL');
  const post = /^\/(?:(?:c\/(\d+))|([\w]+))(?:\/[1-9]\d*)?\/([1-9]\d*)\/?$/.exec(url.pathname);
  const message = Number(post?.[3]);
  if (!post || post[2] === 'c' || !Number.isSafeInteger(message) || url.searchParams.has('comment'))
    throw new MediaError('invalid_input', 'Expected a single Telegram post');
  const chat = post[1] ? `-100${post[1]}` : `@${post[2]}`;
  return { chat, message };
}

interface TelegramMediaItem {
  media_id: string;
  message_id: string;
  kind: string;
  file_name?: string;
  mime_type?: string;
}

const service = 'Telegram proxy';

/**
 * Proxy failures only the server owner can fix. Each fails every Telegram job alike, so they are
 * not retried and name the fix instead of suggesting another source.
 */
const proxyProblem: ProblemClassifier = (status, type) => {
  if (status === 401)
    return new MediaError(
      'source_not_configured',
      'Telegram proxy rejected the server token; check TELEGRAM_PROXY_TOKEN',
      false,
      { setting: 'TELEGRAM_PROXY_TOKEN', httpStatus: status },
    );
  const problem = type?.split('/').pop();
  if (problem === 'telegram-auth-required')
    return new MediaError(
      'source_not_configured',
      "Telegram proxy's Telegram session was revoked or expired; re-authenticate it on the proxy server",
      false,
      { reason: problem, httpStatus: status },
    );
  if (problem === 'account-frozen')
    return new MediaError(
      'source_not_configured',
      "Telegram restricted the proxy's account; resolve it in Telegram before retrying",
      false,
      { reason: problem, httpStatus: status },
    );
  return undefined;
};
const mediaMime = /^(audio|video|image)\/[\w.+-]+$/i;
const defaultMime: Record<string, string | undefined> = {
  voice: 'audio/ogg',
  photo: 'image/jpeg',
  video_note: 'video/mp4',
};

function matchesMediaId(id: unknown, message: number): id is string {
  return typeof id === 'string' && new RegExp(`^${message}:[0-9]+$`).test(id);
}

function selectMedia(items: TelegramMediaItem[] | undefined, message: number): TelegramMediaItem {
  const matches = Array.isArray(items)
    ? items.filter(
        (item) =>
          item?.message_id === String(message) &&
          matchesMediaId(item.media_id, message) &&
          (['voice', 'audio', 'video', 'video_note', 'gif', 'photo'].includes(item.kind) ||
            (item.kind === 'document' && mediaMime.test(item.mime_type ?? ''))),
      )
    : [];
  if (matches.length !== 1)
    throw new MediaError(
      'invalid_source',
      `Telegram post must contain exactly one supported media item; it has ${matches.length}`,
      false,
      { mediaItems: matches.length },
    );
  return matches[0]!;
}

export class TelegramSource extends DownloadSource {
  readonly kind = 'telegram';
  constructor(
    options: DownloadOptions,
    private readonly baseUrl?: string,
    private readonly token?: string,
  ) {
    super(options);
  }
  private telegramUrl(path: string): string {
    const notConfigured = (message: string) =>
      new MediaError('source_not_configured', message, false, { setting: 'TELEGRAM_PROXY_URL' });
    if (!this.baseUrl) throw notConfigured('Telegram source requires TELEGRAM_PROXY_URL');
    let base: URL;
    try {
      base = new URL(this.baseUrl);
    } catch {
      throw notConfigured('Invalid Telegram proxy configuration');
    }
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password)
      throw notConfigured('Invalid Telegram proxy configuration');
    return `${base.href.replace(/\/$/, '')}${path}`;
  }
  private telegramHeaders(): Record<string, string> {
    return this.token ? { Authorization: `Bearer ${this.token}` } : {};
  }
  protected async resolveSource(source: Source, { signal }: AdapterContext) {
    const { chat, message } = telegramReference(source.uri);
    const headers = this.telegramHeaders();
    let chatId: unknown = chat;
    if (chat.startsWith('@')) {
      const response = await checkedFetch(
        this.telegramUrl(`/resolve?value=${encodeURIComponent(chat)}`),
        { signal, headers },
        service,
        proxyProblem,
      );
      const data = await serviceJson<{ data?: { peer?: { id?: unknown } } }>(
        response,
        service,
        signal,
      );
      chatId = data?.data?.peer?.id;
    }
    if (typeof chatId !== 'string' || !/^-?[1-9]\d*$/.test(chatId))
      throw new MediaError('source_not_found', 'Telegram chat was not resolved');
    const manifest = await checkedFetch(
      this.telegramUrl(`/chats/${chatId}/messages/${message}/media?include_album=false`),
      { signal, headers },
      service,
      proxyProblem,
    );
    const media = await serviceJson<{ data?: TelegramMediaItem[] }>(manifest, service, signal);
    const item = selectMedia(media?.data, message);
    const mimeType = mediaMime.test(item.mime_type ?? '') ? item.mime_type : defaultMime[item.kind];
    return {
      source,
      fileName: safeName(item.file_name || `telegram-${item.kind}`),
      ...(mimeType ? { mimeType } : {}),
      // Proxy item IDs (<message>:<n>) repeat across chats, so the reusable identity names the
      // chat. Results saved under a bare item ID therefore never match a new lookup.
      metadata: { chatId, message, itemId: item.media_id, mediaId: `${chatId}:${item.media_id}` },
    };
  }
  protected async download(
    resolved: ResolvedSource,
    { signal }: AdapterContext,
    target: DownloadTarget,
  ) {
    const { chatId, message, itemId } = resolved.metadata;
    if (
      typeof chatId !== 'string' ||
      !/^-?[1-9]\d*$/.test(chatId) ||
      typeof message !== 'number' ||
      !Number.isSafeInteger(message) ||
      message <= 0 ||
      !matchesMediaId(itemId, message)
    )
      throw new MediaError('invalid_source', 'Invalid resolved Telegram media reference');
    // The proxy runs few downloads at once and sends headers only when this one starts.
    const response = await checkedFetch(
      this.telegramUrl(`/chats/${chatId}/messages/${message}/media/${encodeURIComponent(itemId)}`),
      { signal, headers: this.telegramHeaders() },
      service,
      proxyProblem,
      queuedFetch,
    );
    return saveResponse(response, target, signal, service);
  }
}
