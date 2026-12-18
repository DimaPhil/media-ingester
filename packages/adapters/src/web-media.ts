import { addAbortSignal, type Readable } from 'node:stream';
import { Parser } from 'htmlparser2';

const manifests = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
  'application/dash+xml',
]);

export function classifyHttpResponse(contentType: string | undefined, uri: string) {
  const mime = contentType?.split(';')[0]?.trim().toLowerCase();
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html';
  if (
    manifests.has(mime ?? '') ||
    ((!mime || mime === 'text/plain' || mime === 'application/octet-stream') &&
      /\.(m3u8|mpd)$/i.test(new URL(uri).pathname))
  )
    return 'manifest';
  return 'direct';
}

export async function readBoundedText(
  stream: NodeJS.ReadableStream,
  maxBytes: number,
  signal: AbortSignal,
) {
  const chunks: Buffer[] = [];
  let size = 0;
  const input = addAbortSignal(signal, stream as Readable);
  try {
    for await (const part of input) {
      const chunk = Buffer.from(part);
      chunks.push(chunk.subarray(0, maxBytes - size));
      size += chunk.length;
      if (size >= maxBytes) break;
    }
    signal.throwIfAborted();
    return { text: Buffer.concat(chunks).toString('utf8'), truncated: size >= maxBytes };
  } finally {
    input.destroy();
  }
}

const players = new Set([
  'kinescope.io',
  'player.vimeo.com',
  'vimeo.com',
  'fast.wistia.net',
  'fast.wistia.com',
  'iframe.mediadelivery.net',
  'iframe.videodelivery.net',
  'rutube.ru',
  'player.twitch.tv',
  'videos.sproutvideo.com',
  'play.vidyard.com',
  'player.mux.com',
  'content.jwplatform.com',
  'cdn.jwplayer.com',
  'player.bilibili.com',
]);
const embeds = new Set([
  'youtube.com',
  'youtube-nocookie.com',
  'loom.com',
  'dailymotion.com',
  'geo.dailymotion.com',
]);

export function discoverEmbeddedIframes(html: string, finalUrl: string) {
  let base: URL | undefined;
  let ignored = 0;
  const sources = new Set<string>();
  const skip = new Set(['noscript', 'script', 'style']);
  // Decode attribute entities exactly once, including in the base URL.
  new Parser({
    onopentag(tag, attrs) {
      if (skip.has(tag)) ignored++;
      if (ignored) return;
      if (tag === 'base' && attrs.href && !base)
        base = URL.parse(attrs.href, finalUrl) ?? undefined;
      if (tag === 'iframe') {
        const src = attrs.src?.trim();
        const candidate =
          src && !/^(?:about:|javascript:|data:)/i.test(src) ? src : attrs['data-src']?.trim();
        if (candidate) sources.add(candidate);
      }
    },
    onclosetag(tag) {
      if (skip.has(tag)) ignored--;
    },
  }).end(html);
  const knownPlayers = new Set<string>();
  const otherEmbeds = new Set<string>();
  for (const src of sources) {
    const url = URL.parse(src, base ?? finalUrl);
    if (
      !url ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      (url.port && !['80', '443'].includes(url.port))
    )
      continue;
    url.hash = '';
    const host = url.hostname.replace(/^www\./, '').replace(/\.$/, '');
    const path = url.pathname;
    if (
      players.has(host) ||
      /\.(getcourse\.ru|cloudflarestream\.com)$/.test(host) ||
      (embeds.has(host) && path.startsWith('/embed/')) ||
      (['vk.com', 'vkvideo.ru'].includes(host) && path === '/video_ext.php')
    )
      knownPlayers.add(url.href);
    else if (
      /\/(embed|player)\//i.test(path) &&
      !/(^|\.)(googletagmanager\.com|google\.com|js\.stripe\.com)$/.test(host)
    )
      otherEmbeds.add(url.href);
  }
  return { knownPlayers: [...knownPlayers], otherEmbeds: [...otherEmbeds] };
}
