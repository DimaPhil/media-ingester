import { NodeProviders } from '../src/providers.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ArticleRequest } from '@media-ingest/contracts';
import type { ArticleDraft, ChunkOutput } from '@media-ingest/sdk';
import { NodeArticles } from '../src/article/articles.js';
import {
  candidateFrames,
  candidateSeconds,
  differenceHash,
  fitSceneBudget,
  hammingDistance,
  MAX_CANDIDATES,
  selectDistinct,
  spread,
} from '../src/article/candidates.js';
import { cropFilter, renderFigures } from '../src/article/render.js';
import {
  articleDraft,
  articleStyleGuide,
  plainText,
  saneCrop,
  transcriptLines,
  writerPrompt,
  writerSchema,
  type WriterContext,
} from '../src/article/writer.js';
import { NodeFiles } from '../src/files.js';
import type { FrameStore } from '../src/frame-store.js';
import type { ReasoningInput, SubscriptionReasoner } from '../src/reasoning/reasoner.js';
import { formatSelector } from '../src/sources/yt-dlp-base.js';

const run = promisify(execFile);
const ffmpeg = (args: string[], output: string) =>
  run('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args, output]);
const signal = new AbortController().signal;
let root: string;
let slides: string;
let still: string;
let audio: string;
let busy: string;
beforeAll(async () => {
  // Credential homes must be canonical; macOS tmpdir() is under the /var -> /private/var symlink.
  root = await realpath(await mkdtemp(join(tmpdir(), 'media-article-')));
  slides = join(root, 'slides.mp4');
  still = join(root, 'still.mp4');
  audio = join(root, 'audio.wav');
  // Seven different pictures of four seconds each, with a tone: a talk with slide changes.
  const pictures = [
    'testsrc',
    'smptebars',
    'rgbtestsrc',
    'testsrc2',
    'yuvtestsrc',
    'pal75bars',
    'smptehdbars',
  ];
  await ffmpeg(
    [
      ...pictures.flatMap((name) => ['-f', 'lavfi', '-i', `${name}=d=4:s=320x180:r=10`]),
      '-f',
      'lavfi',
      '-i',
      'sine=d=28',
      '-filter_complex',
      `${pictures.map((_, index) => `[${index}:v]`).join('')}concat=n=${pictures.length}:v=1:a=0[v]`,
      '-map',
      '[v]',
      '-map',
      `${pictures.length}:a`,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
    ],
    slides,
  );
  await ffmpeg(
    [
      '-f',
      'lavfi',
      '-i',
      'testsrc=d=12:s=320x180:r=5',
      '-vf',
      'select=eq(n\\,0),loop=59:1:0,setpts=N/5/TB',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
    ],
    still,
  );
  await ffmpeg(['-f', 'lavfi', '-i', 'sine=d=3'], audio);
  // A tiny video whose picture changes every second for 130 seconds: well over 100 candidates.
  busy = join(root, 'busy.mp4');
  await ffmpeg(
    [
      '-f',
      'lavfi',
      '-i',
      "nullsrc=s=64x36:r=1:d=130,geq=lum='255*mod(floor(X/8)+floor(Y/6)+N\\,2)*mod(N*37+X\\,256)/255':cb=128:cr=128",
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
    ],
    busy,
  );
}, 60_000);
afterAll(() => rm(root, { recursive: true, force: true }));

const transcript: ChunkOutput = {
  text: 'First point. Second point.',
  segments: [
    { startMs: 1000, endMs: 4000, text: 'First point.' },
    { startMs: 9000, endMs: 12_000, text: 'Second point.' },
  ],
  timeRanges: [],
  detectedLanguage: null,
};
const candidates = [
  { id: 'f01', atMs: 5000, path: '/c/frame-5.jpg' },
  { id: 'f02', atMs: 9000, path: '/c/frame-9.jpg' },
];
const context: WriterContext = {
  durationMs: 28_000,
  transcript,
  candidates,
  prompt: 'Write in English for engineers. Categories: AI agents, Databases',
};
const figure = (frameId: string, crop: unknown = null) => ({
  frameId,
  caption: 'What to notice',
  alt: 'A chart with bars',
  crop,
});
function written(overrides: Record<string, unknown> = {}) {
  return {
    title: 'Agents need **checks**, not prose',
    dek: 'The speaker argues for deterministic checks.',
    takeaways: [
      { label: 'Encode', text: 'Turn corrections into lint rules.', atMs: 1000 },
      { label: 'Verify', text: 'Review artifacts.', atMs: 9000 },
      { label: 'Fix', text: 'Improve the loop first.', atMs: 12_000 },
    ],
    sections: [
      {
        heading: 'Does it scale?',
        atMs: 1000,
        paragraphs: ['Uses `useEffect` bans.', ' '],
        figure: figure('f01'),
      },
      {
        heading: 'Checks beat prose',
        atMs: 9000,
        paragraphs: ['- A [link](https://x.test) here.'],
        figure: figure('f02'),
      },
      {
        heading: 'What is the payoff?',
        atMs: 12_000,
        paragraphs: ['Reverts fell.'],
        figure: null,
      },
    ],
    audience: 'Worth watching if you lead a team.',
    categories: ['AI agents', 'Cooking', 'ai agents ', 'Databases'],
    language: 'en',
    sourceLanguage: 'en',
    ...overrides,
  };
}

describe('candidate frames', () => {
  it('takes the second after each change and samples a static video at intervals', () => {
    expect(candidateSeconds([4, 8, 12, 16, 20, 27], 28_000)).toEqual([5, 9, 13, 17, 21, 27]);
    // Too few changes: four evenly spaced frames are added.
    expect(candidateSeconds([4], 28_000)).toEqual([3, 5, 10, 17, 24]);
    expect(candidateSeconds([], 500)).toEqual([0]);
    expect(candidateSeconds([], 2 * 3_600_000)).toHaveLength(24);
    expect(
      candidateSeconds(
        Array.from({ length: 1000 }, (_, index) => index * 3),
        3_600_000,
      ),
    ).toHaveLength(240);
  });
  it('drops near-duplicate pictures and spreads the cap across the video', () => {
    const gray = (step: number) =>
      Uint8Array.from({ length: 72 }, (_, index) => (index * step) % 251);
    expect(hammingDistance(differenceHash(gray(7)), differenceHash(gray(7)))).toBe(0);
    expect(hammingDistance(differenceHash(gray(7)), differenceHash(gray(113)))).toBeGreaterThan(6);
    expect(hammingDistance(0b1011n, 0b0001n)).toBe(2);
    const frames = [0n, 1n, 0xffffn, 0xfffen, 0xffff0000n].map((hash, second) => ({
      hash,
      second,
    }));
    expect(selectDistinct(frames).map((frame) => frame.second)).toEqual([0, 2, 4]);
    const many = Array.from({ length: 100 }, (_, second) => ({
      hash: BigInt(second) << 20n,
      second,
    }));
    const kept = selectDistinct(many);
    expect(kept.length).toBeLessThanOrEqual(MAX_CANDIDATES);
    expect(spread([1, 2, 3, 4, 5, 6, 7, 8, 9], 3)).toEqual([1, 5, 9]);
    expect(spread([1, 2, 3], 1)).toEqual([1]);
    expect(spread([1, 2], 5)).toEqual([1, 2]);
  });
  it('spreads large JPEGs across the video within the base64 budget', () => {
    const frames = Array.from({ length: 40 }, (_, index) => ({ index, size: 256 * 1024 }));
    const selected = fitSceneBudget(frames);
    expect(selected).toHaveLength(23);
    expect(selected[0]).toBe(frames[0]);
    expect(selected.at(-1)).toBe(frames.at(-1));
    expect(fitSceneBudget([])).toEqual([]);
  });
  it.each([
    ['320x180', '320x180'],
    ['1920x1080', '1280x720'],
    ['1080x1920', '720x1280'],
  ])('bounds %s candidates without upscaling', async (size, expected) => {
    const video = join(root, size + '.mp4');
    await ffmpeg(['-f', 'lavfi', '-i', `color=s=${size}:r=1:d=1`], video);
    const [frame] = await candidateFrames(video, 1000, join(root, size), signal);
    const { stdout } = await run('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'stream=width,height',
      '-of',
      'csv=p=0:s=x',
      frame!.path,
    ]);
    expect(stdout.trim()).toBe(expected);
  });
  it('finds each slide of a real video once, a second after it appears', async () => {
    const frames = await candidateFrames(slides, 28_000, join(root, 'candidates'), signal);
    // The encoder starts every slide with a keyframe; the opening picture counts as a change.
    expect(frames.map((frame) => frame.atMs)).toEqual([
      1000, 5000, 9000, 13_000, 17_000, 21_000, 25_000,
    ]);
    expect(frames.map((frame) => frame.id)).toEqual([
      'f01',
      'f02',
      'f03',
      'f04',
      'f05',
      'f06',
      'f07',
    ]);
    for (const frame of frames) {
      const bytes = await readFile(frame.path);
      expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    }
  });
  it('samples once per second when keyframes are too sparse to compare', async () => {
    const sparse = join(root, 'sparse.mp4');
    await ffmpeg(
      ['-i', slides, '-an', '-c:v', 'libx264', '-x264-params', 'keyint=1000:scenecut=0'],
      sparse,
    );
    const frames = await candidateFrames(sparse, 28_000, join(root, 'sparse-candidates'), signal);
    expect(frames.map((frame) => frame.atMs)).toEqual(
      expect.arrayContaining([5000, 9000, 13_000, 17_000, 21_000, 25_000]),
    );
  });
  // Extracting over 100 JPEGs can exceed Vitest's five seconds on FFmpeg 7 CI runners.
  it('reads well over 100 candidate seconds', async () => {
    const directory = join(root, 'busy-candidates');
    const frames = await candidateFrames(busy, 130_000, directory, signal);
    const written = (await readdir(directory)).filter((name) => name.endsWith('.jpg'));
    expect(written.length).toBeGreaterThan(100);
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.length).toBeLessThanOrEqual(MAX_CANDIDATES);
  }, 20_000);
  it('offers one frame of a video that never changes and classifies unreadable video', async () => {
    const frames = await candidateFrames(still, 12_000, join(root, 'still-candidates'), signal);
    expect(frames).toHaveLength(1);
    await expect(candidateFrames(audio, 3000, join(root, 'none'), signal)).rejects.toMatchObject({
      code: 'invalid_media',
    });
  });
  it('limits yt-dlp video height only when asked', () => {
    expect(formatSelector(false)).toBe('best[ext=mp4]/best/bv*+ba/b');
    expect(formatSelector(false, 720)).toBe('bv*[height<=720]+ba/b[height<=720]/bv*+ba/b');
    expect(formatSelector(true, 720)).toBe(
      'bestaudio/worst[vcodec!=none][acodec!=none]/best[ext=mp4]/best',
    );
    expect(formatSelector(false, 0)).toBe('best[ext=mp4]/best/bv*+ba/b');
  });
});

describe('article writer', () => {
  it('gives the writer the style guide, the request as data, frame ids and timestamped lines', async () => {
    const prompt = await writerPrompt(context);
    expect(prompt).toContain(await articleStyleGuide());
    expect(prompt).toContain('ASD-STE100');
    expect(prompt).toContain(JSON.stringify(context.prompt));
    expect(prompt).toContain('[{"id":"f01","atMs":5000},{"id":"f02","atMs":9000}]');
    expect(prompt).toContain('[1000] First point.\n[9000] Second point.');
    expect(prompt).toContain('1280 pixels on its longer side');
    expect(prompt).toContain('section.atMs <= figure.atMs < nextSection.atMs');
    expect(prompt).toContain('between 0 and 28000');
    const silent = await writerPrompt({ ...context, candidates: [], prompt: undefined });
    expect(silent).toContain('Every `figure` must be null');
    expect(silent).toContain('\nnull\n');
    expect(
      await writerPrompt({ ...context, transcript: { ...transcript, segments: [] } }),
    ).toContain('The video has no speech');
  });
  it('condenses an over-long transcript instead of splitting the call', () => {
    const segments = Array.from({ length: 600 }, (_, index) => ({
      startMs: index * 5000,
      endMs: index * 5000 + 4000,
      text: `Sentence number ${index} with several more words in it.`,
    }));
    expect(transcriptLines(segments)).toMatchObject({ condensed: false });
    expect(transcriptLines(segments).lines.split('\n')).toHaveLength(600);
    // Merging into 30-second blocks is enough for a slightly smaller budget.
    const merged = transcriptLines(segments, 32_000);
    expect(merged.condensed).toBe(false);
    expect(merged.lines.split('\n')).toHaveLength(100);
    const tight = transcriptLines(segments, 8000);
    expect(tight.condensed).toBe(true);
    expect(tight.lines.length).toBeLessThanOrEqual(8000);
    expect(tight.lines.split('\n')).toHaveLength(100);
    expect(tight.lines).toMatch(/^\[0\] Sentence number 0 .* …\n\[30000\] /);
  });
  it('accepts a good article and repairs small faults', () => {
    const draft = articleDraft(written(), context, 'claude-code');
    expect(draft.article).toEqual({
      title: 'Agents need checks, not prose',
      dek: 'The speaker argues for deterministic checks.',
      takeaways: written().takeaways,
      sections: [
        {
          heading: 'Does it scale?',
          atMs: 1000,
          paragraphs: ['Uses `useEffect` bans.'],
          figure: { atMs: 5000, caption: 'What to notice', alt: 'A chart with bars' },
        },
        {
          heading: 'Checks beat prose',
          atMs: 9000,
          paragraphs: ['A link here.'],
          figure: { atMs: 9000, caption: 'What to notice', alt: 'A chart with bars' },
        },
        {
          heading: 'What is the payoff?',
          atMs: 12_000,
          paragraphs: ['Reverts fell.'],
        },
      ],
      audience: 'Worth watching if you lead a team.',
      categories: ['AI agents', 'Databases'],
      language: 'en',
    });
    expect(draft.sourceLanguage).toBe('en');
  });
  it('judges takeaways after cleaning and matches categories as whole names', () => {
    const markup = written({
      takeaways: [
        { label: '>', text: 'Only markup.', atMs: 1000 },
        { label: 'Verify', text: 'Review artifacts.', atMs: 9000 },
      ],
    });
    expect(() => articleDraft(markup, context, 'codex')).toThrow(
      'usable takeaways: 1 of 2 returned; at least 2 are required',
    );
    const draft = articleDraft(
      written({ categories: ['AI', 'Databases'] }),
      { ...context, prompt: 'Explain the main claims. Categories: Databases' },
      'codex',
    );
    expect(draft.article.categories).toEqual(['Databases']);
  });
  it.each([
    [999, false],
    [1000, true],
    [8999, true],
    [9000, false],
    [9001, false],
  ] as const)('checks the section boundary at %i ms', (atMs, accepted) => {
    const draft = draftOf(written(), [{ ...candidates[0]!, atMs }]);
    expect(Boolean(draft.article.sections[0]!.figure)).toBe(accepted);
  });
  it('allows the next section to use its opening frame and excludes the video end', () => {
    const sections = written().sections;
    const draft = draftOf(
      written({
        sections: [
          { ...sections[0]!, figure: figure('f02') },
          sections[1]!,
          { ...sections[2]!, figure: figure('f01') },
        ],
      }),
      [{ ...candidates[0]!, atMs: context.durationMs }, candidates[1]!],
    );
    expect(draft.article.sections.map((s) => s.figure?.atMs)).toEqual([undefined, 9000, undefined]);
  });
  it('drops a figure that names an unknown or repeated frame or has no caption, and a bad crop', () => {
    const sections = written().sections;
    const draft = articleDraft(
      written({
        sections: [
          { ...sections[0]!, figure: figure('f01', { x: 0.2, y: 0.1, w: 0.7, h: 0.8 }) },
          { ...sections[1]!, atMs: 6000, figure: figure('f01') },
          { ...sections[2]!, atMs: 7000, figure: figure('f99') },
          { ...sections[2]!, atMs: 8000, figure: { ...figure('f02'), caption: ' ' } },
          {
            ...sections[2]!,
            atMs: 9000,
            figure: { ...figure('f02', { x: 0, y: 0, w: 0.2, h: 1 }), alt: '' },
          },
        ],
        takeaways: [...written().takeaways, ...written().takeaways, ...written().takeaways],
        categories: ['AI agents'],
        language: 'not a tag',
        sourceLanguage: null,
        title: `${'Long title word '.repeat(12)}end`,
      }),
      { ...context, prompt: undefined },
      'codex',
    );
    const figures = draft.article.sections.map((section) => section.figure);
    expect(figures).toEqual([
      {
        atMs: 5000,
        caption: 'What to notice',
        alt: 'A chart with bars',
        crop: { x: 0.2, y: 0.1, w: 0.7, h: 0.8 },
      },
      undefined,
      undefined,
      undefined,
      { atMs: 9000, caption: 'What to notice', alt: 'What to notice' },
    ]);
    expect(draft.article.takeaways).toHaveLength(6);
    expect(draft.article.categories).toEqual([]);
    expect(draft.article.language).toBe('und');
    expect(draft.sourceLanguage).toBeNull();
    expect(draft.article.title.length).toBeLessThanOrEqual(120);
    expect(draft.article.title.endsWith('…')).toBe(true);
  });
  it('accepts a one-section article for a short clip', () => {
    const draft = articleDraft(
      written({ sections: written().sections.slice(0, 1) }),
      context,
      'claude-code',
    );
    expect(draft.article.sections).toHaveLength(1);
  });
  it.each([20, 41, 42, 200])('accepts %i sections for a long talk', (length) => {
    const base = written().sections[1]!;
    const sections = Array.from({ length }, (_, index) => ({
      ...base,
      heading: `Part ${index + 1}`,
      atMs: index * 100,
      figure: null,
    }));
    const draft = articleDraft(written({ sections }), context, 'claude-code');
    expect(draft.article.sections).toHaveLength(length);
  });
  it.each([
    ['fields do not match the schema at title', { title: 7 }, { schemaPath: 'title' }],
    [
      'usable takeaways: 1 of 2 returned',
      { takeaways: [written().takeaways[0], { label: '', text: 'x', atMs: 1 }] },
      {},
    ],
    ['0 sections returned; 1 to 200 are allowed', { sections: [] }, { sections: 0 }],
    [
      '201 sections returned; 1 to 200 are allowed',
      { sections: Array(201).fill(written().sections[1]) },
      { sections: 201, maxSections: 200 },
    ],
    [
      'sections.2.paragraphs has no text',
      {
        sections: [
          ...written().sections.slice(0, 2),
          { ...written().sections[2]!, paragraphs: [' '] },
        ],
      },
      {},
    ],
    [
      'sections.2.atMs is 30000 ms, outside the video (0 to 28000 ms)',
      {
        sections: [...written().sections.slice(0, 2), { ...written().sections[2]!, atMs: 30_000 }],
      },
      { field: 'sections.2.atMs', atMs: 30_000 },
    ],
    [
      'takeaways.0.atMs is -1 ms, outside the video',
      { takeaways: [{ label: 'a', text: 'b', atMs: -1 }, ...written().takeaways] },
      {},
    ],
    ['required field audience is empty', { audience: '  ' }, { field: 'audience' }],
    ['required field title is empty', { title: ' # ' }, { field: 'title' }],
  ])('fails retryably when the article is unusable: %s', (message, overrides, details) => {
    let error: unknown;
    try {
      articleDraft(written(overrides), context, 'claude-code');
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toMatchObject({
      code: 'provider_invalid_output',
      retryable: true,
      details: { provider: 'claude-code', ...details },
    });
    expect((error as Error).message).toContain(message);
  });
  it('clamps a timestamp just past the end and validates crops and plain text', () => {
    const sections = written().sections;
    const draft = articleDraft(
      written({ sections: [...sections.slice(0, 2), { ...sections[2]!, atMs: 28_600.4 }] }),
      context,
      'codex',
    );
    expect(draft.article.sections[2]!.atMs).toBe(28_000);
    expect(saneCrop(null)).toBeUndefined();
    expect(saneCrop({ x: 0, y: 0, w: 1, h: 1 })).toBeUndefined();
    expect(saneCrop({ x: 0.5, y: 0, w: 0.6, h: 0.9 })).toBeUndefined();
    expect(saneCrop({ x: -0.1, y: 0, w: 0.6, h: 0.9 })).toBeUndefined();
    expect(saneCrop({ x: 0, y: 0, w: Number.NaN, h: 0.9 })).toBeUndefined();
    expect(saneCrop({ x: 0, y: 0, w: 0.9, h: 0.39 })).toBeUndefined();
    expect(saneCrop({ x: 0.5, y: 0.2, w: 0.5005, h: 0.8 })).toEqual({
      x: 0.5,
      y: 0.2,
      w: 0.5,
      h: 0.8,
    });
    expect(plainText('## Heading\n> quote __bold__ and `code`')).toBe(
      'Heading\nquote bold and `code`',
    );
    expect(
      plainText('See ![a chart](https://x.test/p.png "t") and [this](<https://x.test/a b>).'),
    ).toBe('See a chart and this.');
    expect(writerSchema.safeParse(written()).success).toBe(true);
  });
  it('strips backticks from plain-text title, headings, takeaway labels and alt, and drops far out-of-span figures', () => {
    const longContext: WriterContext = {
      ...context,
      durationMs: 300_000,
      candidates: [
        { id: 'f01', atMs: 5_000, bytes: new Uint8Array([1]) },
        { id: 'f02', atMs: 240_000, bytes: new Uint8Array([2]) },
      ],
    };
    const draft = articleDraft(
      written({
        title: 'Using `Pi` with `vLLM`',
        takeaways: [
          { label: '`BTC` plan', text: 'Watch `$80k` closely.', atMs: 1_000 },
          { label: '`ETH` risk', text: 'Keep `0.0253` intact.', atMs: 100_000 },
        ],
        sections: [
          {
            heading: 'Check `BTC` first',
            atMs: 1_000,
            paragraphs: ['`BTC` held `$80k`.'],
            figure: {
              frameId: 'f01',
              caption: 'Shows `BTC` level.',
              alt: 'Chart of `BTC` bars',
              crop: null,
            },
          },
          {
            heading: 'Early section borrowing late frame',
            atMs: 30_000,
            paragraphs: ['This section ends at 60s.'],
            figure: {
              frameId: 'f02',
              caption: 'From 4 minutes in.',
              alt: 'Late slide',
              crop: null,
            },
          },
          {
            heading: 'Later section',
            atMs: 60_000,
            paragraphs: ['Continues the talk.'],
            figure: null,
          },
        ],
      }),
      longContext,
      'claude-code',
    );
    expect(draft.article.title).toBe('Using Pi with vLLM');
    expect(draft.article.takeaways[0]!.label).toBe('BTC plan');
    expect(draft.article.takeaways[0]!.text).toBe('Watch `$80k` closely.');
    expect(draft.article.sections[0]!.heading).toBe('Check BTC first');
    expect(draft.article.sections[0]!.paragraphs[0]).toBe('`BTC` held `$80k`.');
    expect(draft.article.sections[0]!.figure?.caption).toBe('Shows `BTC` level.');
    expect(draft.article.sections[0]!.figure?.alt).toBe('Chart of BTC bars');
    expect(draft.article.sections[1]!.figure).toBeUndefined();
  });
});

function memoryStore() {
  const stored = new Map<string, Uint8Array>();
  const store: FrameStore = {
    async put(_owner, _job, bytes) {
      const id = createHash('sha256').update(bytes).digest('hex');
      stored.set(id, bytes);
      return id;
    },
    async read(_owner, id) {
      return stored.get(id) ?? null;
    },
  };
  return { store, stored };
}
const draftOf = (output: Record<string, unknown>, frames = candidates): ArticleDraft =>
  articleDraft(output, { ...context, candidates: frames }, 'claude-code');

describe('figure rendering', () => {
  it('stores full-resolution WebP frames, applies a crop and drops a frame past the end', async () => {
    const { store, stored } = memoryStore();
    const sections = written().sections;
    const draft = articleDraft(
      written({
        sections: [
          sections[0]!,
          { ...sections[1]!, figure: figure('f02', { x: 0.25, y: 0, w: 0.5, h: 0.5 }) },
          { ...sections[2]!, figure: figure('f03') },
        ],
      }),
      // The video stream ends before the declared duration.
      { ...context, durationMs: 100_000, candidates: [...candidates, { id: 'f03', atMs: 90_000 }] },
      'claude-code',
    );
    expect(draft.article.sections[2]!.figure?.atMs).toBe(90_000);
    const { article, frames } = await renderFigures(
      { videoPath: slides, draft, directory: join(root, 'figures'), owner: 'owner', jobId: 'job' },
      store,
      signal,
    );
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({
      atMs: 5000,
      width: 320,
      height: 180,
      contentType: 'image/webp',
    });
    expect(frames[1]).toMatchObject({ atMs: 9000, width: 160, height: 90 });
    for (const frame of frames) {
      const bytes = Buffer.from(stored.get(frame.id)!);
      expect(bytes.length).toBe(frame.bytes);
      expect(bytes.toString('latin1', 0, 4) + bytes.toString('latin1', 8, 12)).toBe('RIFFWEBP');
      expect(frame.id).toBe(createHash('sha256').update(bytes).digest('hex'));
    }
    expect(article.sections.map((section) => section.figure)).toEqual([
      { frameId: frames[0]!.id, atMs: 5000, caption: 'What to notice', alt: 'A chart with bars' },
      { frameId: frames[1]!.id, atMs: 9000, caption: 'What to notice', alt: 'A chart with bars' },
      undefined,
    ]);
    expect(cropFilter({ x: 0.25, y: 0, w: 0.5, h: 0.5 })).toBe(
      'crop=trunc(iw*0.5000/2)*2:trunc(ih*0.5000/2)*2:trunc(iw*0.2500):trunc(ih*0.0000)',
    );
    await expect(
      renderFigures(
        { videoPath: audio, draft, directory: join(root, 'figures'), owner: 'owner', jobId: 'job' },
        store,
        signal,
      ),
    ).rejects.toMatchObject({ code: 'invalid_media' });
  });
});

describe('article adapter', () => {
  const request: ArticleRequest = {
    kind: 'article',
    provider: 'claude-code',
    model: 'sonnet',
    prompt: context.prompt,
    source: { kind: 'youtube', uri: 'https://youtu.be/abc' },
  };
  async function setup(output: unknown = written()) {
    const home = await mkdtemp(join(root, 'claude-home-'));
    const files = new NodeFiles({ workRoot: join(root, 'work') });
    const run = vi.fn(async (_input: ReasoningInput) => output);
    const reasoner: SubscriptionReasoner = {
      provider: 'claude-code',
      homeSetting: 'MEDIA_CLAUDE_HOME',
      credentialHome: (options) => options.claudeHome,
      run,
    };
    const transcribe = vi.fn();
    const { store, stored } = memoryStore();
    const articles = new NodeArticles({
      files,
      frames: store,
      subscription: {
        claudeHome: home,
        transcriber: { configured: true, transcribe },
        articleTimeoutMs: 60_000,
      },
      reasoners: { 'claude-code': reasoner },
    });
    const job = { ownerId: 'owner', jobId: 'job', attempt: 1, signal };
    return { articles, run, transcribe, stored, job, files };
  }
  const video = { uri: '', fileName: 'slides.mp4', fingerprint: 'hash' };
  const inspection = { durationMs: 28_000, hasAudio: true, hasVideo: true };

  it('samples periodic images at absolute times from the original', async () => {
    const { job } = await setup();
    const provider = new NodeProviders();
    const frames = await provider.visuals(
      { ...video, uri: slides },
      { index: 1, startMs: 11000, endMs: 22000 },
      'periodic',
      job,
    );
    expect(frames.map((frame) => frame.atMs)).toEqual([11000, 16000, 21000]);
    expect(frames.every((frame) => frame.bytes[0] === 255 && frame.bytes[1] === 216)).toBe(true);
  });
  it('uses prepared frames in one writer call and renders selected frames', async () => {
    const sections = written().sections;
    const { articles, run, transcribe, stored, job, files } = await setup(
      written({ sections: [sections[0], { ...sections[1], figure: figure('f03') }, sections[2]] }),
    );
    const input = { artifact: { ...video, uri: slides }, inspection, request };
    const provider = new NodeProviders();
    const frames = await provider.visuals(
      input.artifact,
      { index: 0, startMs: 0, endMs: 28000 },
      'scenes',
      job,
    );
    const stages: string[] = [];
    const draft = await articles.write({ ...input, frames, transcript }, job, async (stage) => {
      stages.push(stage);
    });
    expect(stages).toEqual(['writing']);
    expect(transcribe).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(1);
    const sent = run.mock.calls[0]![0];
    expect(sent.model).toBe('sonnet');
    expect(sent.frames).toHaveLength(7);
    expect(sent.frames[1]).toMatchObject({ timestampMs: 5000, label: 'Frame f02 at 5000 ms' });
    await expect(stat(sent.frames[0]!.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(sent.prompt).toContain('"id":"f07","atMs":25000');
    expect(JSON.parse(sent.jsonSchema)).not.toHaveProperty('$schema');
    expect(JSON.parse(sent.jsonSchema).required).toContain('sourceLanguage');
    const rendered = await articles.render({ ...input, draft }, job);
    expect(rendered.frames.map((frame) => frame.atMs)).toEqual([1000, 9000]);
    expect(stored.size).toBe(2);
    expect((await stat(join(files.workspace(job), 'article-figures', 'figure-0.webp'))).size).toBe(
      rendered.frames[0]!.bytes,
    );
  });
  it('writes without figures from audio only', async () => {
    const { articles, run, transcribe, job } = await setup(
      written({
        sections: written().sections.map((section) => ({ ...section, figure: figure('f01') })),
      }),
    );
    const input = {
      artifact: { ...video, uri: audio },
      inspection: { durationMs: 28_000, hasAudio: true, hasVideo: false },
      request,
    };
    const draft = await articles.write({ ...input, frames: [], transcript }, job, async () => {});
    expect(run.mock.calls[0]![0].frames).toEqual([]);
    expect(draft.article.sections.every((section) => !section.figure)).toBe(true);
    expect((await articles.render({ ...input, draft }, job)).frames).toEqual([]);
    expect(transcribe).not.toHaveBeenCalled();
  });
  it('fails without speech and frames, without a model, and on an unusable article', async () => {
    const { articles, run, job } = await setup({ ...written(), sections: [] });
    const empty = { ...transcript, text: ' ', segments: [] };
    const input = {
      artifact: { ...video, uri: audio },
      inspection: { durationMs: 3000, hasAudio: true, hasVideo: false },
      request,
    };
    await expect(
      articles.write({ ...input, frames: [], transcript: empty }, job, async () => {}),
    ).rejects.toMatchObject({ code: 'invalid_media' });
    expect(run).not.toHaveBeenCalled();
    await expect(
      articles.write({ ...input, frames: [], transcript }, job, async () => {}),
    ).rejects.toMatchObject({ code: 'provider_invalid_output', retryable: true });
    const bare = new NodeArticles({
      files: new NodeFiles({ workRoot: root }),
      frames: memoryStore().store,
    });
    await expect(
      bare.write({ ...input, frames: [], transcript }, job, async () => {}),
    ).rejects.toMatchObject({
      code: 'provider_not_configured',
      details: { setting: 'MEDIA_CLAUDE_HOME' },
    });
  });
});
