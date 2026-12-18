import { Readable, PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import {
  classifyHttpResponse,
  discoverEmbeddedIframes,
  readBoundedText,
} from '../src/web-media.js';

it('uses the final MIME type before falling back to manifest path suffixes', () => {
  for (const mime of [
    'APPLICATION/VND.APPLE.MPEGURL; charset=utf-8',
    'application/x-mpegurl',
    'audio/mpegurl',
    'audio/x-mpegurl',
    'application/dash+xml',
  ])
    expect(classifyHttpResponse(mime, 'https://video.example/a')).toBe('manifest');
  for (const mime of [undefined, 'text/plain', 'application/octet-stream'])
    for (const ext of ['m3u8', 'MPD'])
      expect(classifyHttpResponse(mime, 'https://video.example/a.' + ext + '?x=1')).toBe(
        'manifest',
      );
  for (const mime of ['text/html; charset=utf-8', 'application/xhtml+xml'])
    expect(classifyHttpResponse(mime, 'https://video.example/a.mpd')).toBe('html');
  expect(classifyHttpResponse('video/mp4', 'https://video.example/a.mpd')).toBe('direct');
  expect(classifyHttpResponse(undefined, 'https://video.example/?x=a.mpd')).toBe('direct');
});

it('bounds bytes even on an unending stream and closes it on cancellation', async () => {
  const stream = new PassThrough();
  stream.write('ééé');
  const controller = new AbortController();
  expect(await readBoundedText(stream, 4, controller.signal)).toEqual({
    text: 'éé',
    truncated: true,
  });
  expect(stream.destroyed).toBe(true);
  expect(await readBoundedText(Readable.from(['ab', 'cd']), 5, controller.signal)).toEqual({
    text: 'abcd',
    truncated: false,
  });
  const waiting = new PassThrough();
  const pending = readBoundedText(waiting, 128, controller.signal);
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(waiting.destroyed).toBe(true);
});

it('recognizes a lazy GetCourse player, resolves base URLs and decodes entities once', () => {
  const html = `
    <!-- <iframe src="https://player.vimeo.com/hidden"> -->
    <script>let x = '<iframe src="https://player.vimeo.com/hidden">'</script>
    <style>/* <iframe src="https://player.vimeo.com/hidden"> */</style>
    <noscript><iframe src="https://player.vimeo.com/hidden"></iframe></noscript>
    <base href="//kinescope.io/embed/">
    <iframe src="about:blank" data-src="abc?a=1&amp;b=2&#38;c=3&#x26;d=&amp;amp;#foo"></iframe>
    <iframe src="https://kinescope.io/embed/abc?a=1&amp;b=2&amp;c=3&amp;d=&amp;amp;#two" data-src="true"></iframe>
    <iframe src="https://other.example/player/1#time"></iframe>
    <iframe src="https://maps.google.com/embed/1"></iframe>
    <iframe src="https://js.stripe.com/player/1"></iframe>
    <iframe src="https://www.googletagmanager.com/embed/1"></iframe>
    <iframe src="https://other.example/profile"></iframe>
    <iframe src="https://user:pw@kinescope.io/embed/private"></iframe>
    <iframe src="https://other.example:8080/embed/test"></iframe>
    <iframe src="javascript:void(0)"></iframe>`;
  expect(discoverEmbeddedIframes(html, 'https://school.example/lesson')).toEqual({
    knownPlayers: ['https://kinescope.io/embed/abc?a=1&b=2&c=3&d=&amp;'],
    otherEmbeds: ['https://other.example/player/1'],
  });
});
it('distinguishes multiple videos from non-player pages on the same hosts', () => {
  const urls = [
    'www.youtube.com/embed/x',
    'kinescope.io/abc',
    'test.cloudflarestream.com/abc',
    'vk.com/video_ext.php',
    'www.loom.com/embed/42',
  ];
  const html = [...urls, 'www.youtube.com/watch?v=abc', 'vk.com/abc']
    .map((url) => '<iframe src="//' + url + '"></iframe>')
    .join('');
  expect(discoverEmbeddedIframes(html, 'https://page.example').knownPlayers).toEqual(
    urls.map((url) => 'https://' + url),
  );
});
