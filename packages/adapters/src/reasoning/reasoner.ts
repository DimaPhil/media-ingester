import type { AgentProvider } from '@media-ingest/contracts';
import type { Transcriber } from '../local-asr.js';
import type { SubscriptionProcessOptions } from '../subscription-runtime.js';

export interface SubscriptionUnderstandingOptions {
  /** Dedicated Codex credential home: Codex reasoning and the explicit Codex transcription route. */
  codexHome?: string;
  claudeHome?: string;
  codexPath?: string;
  claudePath?: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  /** Deadline of one chunk, synthesis or translation operation. */
  timeoutMs?: number;
  /** Deadline of the one writer call of an article job. */
  articleTimeoutMs?: number;
  /** Local speech recognition for media with audio (ADR 0018). Never a subscription or paid API. */
  transcriber?: Transcriber;
}

export interface Frame {
  path: string;
  timestampMs: number;
  /** Text placed before the image where the agent supports it; default names the timestamp. */
  label?: string;
}
export interface ReasoningInput {
  prompt: string;
  frames: readonly Frame[];
  model: string;
  jsonSchema: string;
}

export interface SubscriptionReasoner {
  readonly provider: AgentProvider;
  /** Server setting that names the credential home, reported when it is missing. */
  readonly homeSetting: string;
  credentialHome(options: SubscriptionUnderstandingOptions): string | undefined;
  run(
    input: ReasoningInput,
    options: SubscriptionUnderstandingOptions,
    processOptions: SubscriptionProcessOptions,
  ): Promise<unknown>;
}
