import { join } from 'node:path';
import {
  MediaError,
  type AdapterContext,
  type ArticleAdapter,
  type ArticleDraft,
  type ArticleInput,
  type ChunkOutput,
  type PreparedFrame,
} from '@media-ingest/sdk';
import type { NodeFiles } from '../files.js';
import type { FrameStore } from '../frame-store.js';
import { ClaudeReasoner } from '../reasoning/claude.js';
import { CodexReasoner } from '../reasoning/codex.js';
import type {
  SubscriptionReasoner,
  SubscriptionUnderstandingOptions,
} from '../reasoning/reasoner.js';
import { reasonOnce } from '../subscription-understanding.js';
import { renderFigures } from './render.js';
import { articleDraft, writerPrompt, writerSchema } from './writer.js';

/** Default deadline of the one writer call: a long transcript and forty images take a while. */
export const DEFAULT_ARTICLE_TIMEOUT_MS = 20 * 60_000;

export interface NodeArticlesOptions {
  files: NodeFiles;
  frames: FrameStore;
  /** Credential homes, binaries, and `articleTimeoutMs`. */
  subscription?: SubscriptionUnderstandingOptions;
  /** Replace a writer, for tests or another agent. */
  reasoners?: Partial<Record<ArticleInput['request']['provider'], SubscriptionReasoner>>;
}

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

  async write(
    {
      frames: candidates,
      inspection,
      request,
      transcript,
    }: ArticleInput & { transcript: ChunkOutput; frames: PreparedFrame[] },
    context: AdapterContext,
    stage: (stage: 'framing' | 'writing') => Promise<void>,
  ): Promise<ArticleDraft> {
    const options = this.subscription;
    const reasoner = this.reasoners[request.provider];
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
        frames: candidates,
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
