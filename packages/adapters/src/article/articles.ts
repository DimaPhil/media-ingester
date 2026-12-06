import { join } from 'node:path';
import {
  MediaError,
  type AdapterContext,
  type ArticleAdapter,
  type ArticleDraft,
  type ArticleInput,
  type ChunkOutput,
} from '@media-ingest/sdk';
import type { NodeFiles } from '../files.js';
import type { FrameStore } from '../frame-store.js';
import { localAsrNotConfigured } from '../local-asr.js';
import { ClaudeReasoner } from '../reasoning/claude.js';
import { CodexReasoner } from '../reasoning/codex.js';
import type {
  SubscriptionReasoner,
  SubscriptionUnderstandingOptions,
} from '../reasoning/reasoner.js';
import { reasonOnce } from '../subscription-understanding.js';
import { candidateFrames } from './candidates.js';
import { renderFigures } from './render.js';
import { articleDraft, writerPrompt, writerSchema } from './writer.js';

/** Default deadline of the one writer call: a long transcript and forty images take a while. */
export const DEFAULT_ARTICLE_TIMEOUT_MS = 20 * 60_000;

export interface NodeArticlesOptions {
  files: NodeFiles;
  frames: FrameStore;
  /** Credential homes, binaries, the local transcriber and `articleTimeoutMs`. */
  subscription?: SubscriptionUnderstandingOptions;
  /** Replace a writer, for tests or another agent. */
  reasoners?: Partial<Record<ArticleInput['request']['provider'], SubscriptionReasoner>>;
}

/**
 * The article pipeline: local speech recognition, scene-based candidate frames, one call to the
 * selected subscription agent, then full-resolution WebP frames in the frame store. Nothing here
 * calls a paid API (ADR 0018).
 */
export class NodeArticles implements ArticleAdapter {
  private readonly reasoners: Record<ArticleInput['request']['provider'], SubscriptionReasoner>;

  constructor(private readonly options: NodeArticlesOptions) {
    this.reasoners = {
      codex: options.reasoners?.codex ?? new CodexReasoner(),
      'claude-code': options.reasoners?.['claude-code'] ?? new ClaudeReasoner(),
    };
  }

  private get subscription(): SubscriptionUnderstandingOptions {
    return this.options.subscription ?? {};
  }

  async transcribe(
    { artifact, inspection }: ArticleInput,
    context: AdapterContext,
  ): Promise<ChunkOutput> {
    if (!inspection.hasAudio)
      return { text: '', segments: [], timeRanges: [], detectedLanguage: null };
    const { transcriber } = this.subscription;
    if (!transcriber) throw localAsrNotConfigured();
    const { durationMs } = inspection;
    const output = await transcriber.transcribe(artifact.uri, context.signal, { durationMs });
    // Decoded audio can run a few milliseconds past the container's duration.
    const segments = output.segments
      .filter((segment) => segment.startMs < durationMs)
      .map((segment) => ({ ...segment, endMs: Math.min(segment.endMs, durationMs) }));
    return { ...output, segments };
  }

  async write(
    { artifact, inspection, request, transcript }: ArticleInput & { transcript: ChunkOutput },
    context: AdapterContext,
    stage: (stage: 'framing' | 'writing') => Promise<void>,
  ): Promise<ArticleDraft> {
    const options = this.subscription;
    const reasoner = this.reasoners[request.provider];
    await stage('framing');
    const candidates = inspection.hasVideo
      ? await candidateFrames(
          artifact.uri,
          inspection.durationMs,
          join(this.options.files.workspace(context), 'article-candidates'),
          context.signal,
          // Two decode passes over the whole video: allow a quarter of its length on a busy host.
          {
            ffmpegPath: options.ffmpegPath,
            timeoutMs: Math.max(15 * 60_000, inspection.durationMs / 4),
          },
        )
      : [];
    if (!transcript.text.trim() && !candidates.length)
      throw new MediaError('invalid_media', 'Source has neither speech nor readable video frames');
    await stage('writing');
    const writer = {
      durationMs: inspection.durationMs,
      transcript,
      candidates,
      ...(request.prompt === undefined ? {} : { prompt: request.prompt }),
    };
    const output = await reasonOnce(
      {
        prompt: await writerPrompt(writer),
        frames: candidates.map((frame) => ({
          path: frame.path,
          timestampMs: frame.atMs,
          label: `Frame ${frame.id} at ${frame.atMs} ms`,
        })),
        schema: writerSchema,
        limitMs: options.articleTimeoutMs ?? DEFAULT_ARTICLE_TIMEOUT_MS,
      },
      request,
      context,
      options,
      reasoner,
    );
    return articleDraft(output, writer, reasoner.provider);
  }

  render({ artifact, draft }: ArticleInput & { draft: ArticleDraft }, context: AdapterContext) {
    return renderFigures(
      {
        videoPath: artifact.uri,
        draft,
        directory: join(this.options.files.workspace(context), 'article-figures'),
        owner: context.ownerId,
        jobId: context.jobId,
      },
      this.options.frames,
      context.signal,
      { ffmpegPath: this.subscription.ffmpegPath, ffprobePath: this.subscription.ffprobePath },
    );
  }
}
