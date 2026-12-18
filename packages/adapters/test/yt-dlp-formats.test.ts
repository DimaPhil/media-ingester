import { expect, it } from 'vitest';
import { selectFormatFromInfo, type YtDlpFormat } from '../src/sources/yt-dlp-formats.js';

const budget = {
  audioOnly: false,
  maxVideoHeight: 720,
  preferredMaxBytes: 1024 ** 3,
  maxBytes: 4 * 1024 ** 3,
  durationMs: 30 * 60_000,
};
const audio = { format_id: 'audio_mp4a-Unknown', vcodec: 'none', ext: 'm4a' };
const tracks = [
  audio,
  ...[1034, 1556, 2590, 4311].map((tbr, i) => ({
    format_id: String(tbr),
    height: [360, 480, 720, 1080][i],
    tbr,
    acodec: 'none',
    protocol: 'm3u8_native',
  })),
];
const choose = (formats: YtDlpFormat[], options: Partial<typeof budget> = {}) =>
  selectFormatFromInfo({ formats }, { ...budget, ...options });

it('selects 720p on a 30 minute split video and budgets missing audio bitrate on long HLS', () => {
  expect(choose(tracks)).toBe('2590+audio_mp4a-Unknown');
  expect(choose(tracks, { durationMs: 91 * 60_000 })).toBe('1034+audio_mp4a-Unknown');
  expect(choose(tracks, { durationMs: 74 * 60_000 })).toBe('1556+audio_mp4a-Unknown');
  // 1556 kbps alone fits here. The missing audio bitrate must still count.
  expect(choose(tracks, { durationMs: 90 * 60_000 })).toBe('1034+audio_mp4a-Unknown');
});
it('uses exact bytes before approximate bytes, then bitrate, and sums both tracks', () => {
  const formats = [
    { ...audio, filesize: 10 },
    { format_id: 'large', height: 720, acodec: 'none', filesize: 91, filesize_approx: 70 },
    { format_id: 'small', height: 480, filesize_approx: 100, tbr: 5000 },
    { format_id: 'tiny', height: 240, filesize: 30 },
  ];
  expect(choose(formats, { preferredMaxBytes: 100 })).toBe('small');
  expect(choose(formats, { preferredMaxBytes: 101 })).toBe('large+audio_mp4a-Unknown');
  expect(choose(formats, { preferredMaxBytes: 29 })).toBe('tiny');
  expect(choose(tracks, { durationMs: 3 * 60 * 60_000 })).toBe('1034+audio_mp4a-Unknown');
  expect(() => choose(tracks, { durationMs: 10 * 60 * 60_000 })).toThrowError(
    expect.objectContaining({ code: 'media_too_large' }),
  );
});
it('prefers muxed uncapped, best audio for transcription and smallest muxed without audio-only', () => {
  const muxed = [
    { format_id: 'mp4', height: 360, ext: 'mp4', filesize: 100 },
    { format_id: 'big', height: 1080, filesize: 200 },
  ];
  expect(choose(muxed, { maxVideoHeight: undefined })).toBe('mp4');
  expect(choose([...tracks, muxed[0]!], { maxVideoHeight: undefined })).toBe('mp4');
  expect(choose(tracks, { maxVideoHeight: undefined })).toBe('4311+audio_mp4a-Unknown');
  expect(
    choose([...tracks, { format_id: 'high', ext: 'mp3', abr: 160 }], { audioOnly: true }),
  ).toBe('high');
  expect(choose(muxed, { audioOnly: true })).toBe('mp4');
  expect(
    choose(
      muxed.map(({ format_id, height }) => ({ format_id, height })),
      { audioOnly: true },
    ),
  ).toBe('mp4');
  expect(choose([{ format_id: 'opus', ext: 'opus' }])).toBe('opus');
});
it('widens only when needed, keeps unknown sizes last, and excludes unsafe protocols and selectors', () => {
  const unknown = { format_id: 'unknown', height: 720 };
  expect(choose([unknown, { format_id: 'low', height: 240, filesize: 25 }])).toBe('low');
  expect(choose([unknown, { format_id: 'huge', height: 360, filesize: 9e9 }])).toBe('unknown');
  expect(choose([{ format_id: 'only', height: 1080 }])).toBe('only');
  expect(choose([{ format_id: 'only', height: 1080 }, { format_id: 'other' }])).toBe('other');
  expect(
    choose([
      unknown,
      { format_id: 'storyboard', protocol: 'mhtml', filesize: 1 },
      { format_id: 'best/b', filesize: 1 },
    ]),
  ).toBe('unknown');
  expect(() => choose([{ format_id: 'bad', protocol: 'rtmp' }])).toThrow('No supported');
  expect(choose([])).toBeUndefined();
  expect(selectFormatFromInfo(undefined, budget)).toBeUndefined();
});
