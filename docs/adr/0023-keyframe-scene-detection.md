# ADR 0023 · Detect scene changes between keyframes and read candidate frames by seeking

**Status** Accepted. Replaces step 3 of the article pipeline in [ADR 0018](0018-local-transcription-and-article-jobs.md); the caps, the settle second, the fixed-interval fallback and the duplicate hash are unchanged.

## Context

Frame selection decoded the whole video twice: once sampled per second to list scene changes, once more to write the chosen seconds. Decoding was the whole cost; the filters were free. The job timeline of [ADR 0022](0022-job-timeline-and-job-page.md) showed a two-hour 720p60 AV1 video spending 160 of 227 seconds in `framing`, and each pass alone took 77 seconds on 16 cores. That video has 444,876 frames and 1,193 keyframes.

## Decision

**Detection.** The video stream is copied without decoding into a Matroska file that keeps only keyframes (`-bsf:v noise=drop=not(key)`), and the scene filter runs on that file. Packets are dropped before the decoder because `-skip_frame nokey` depends on the decoder: ffmpeg 5.1 ignores it for AV1. The copy reports its packet count; when keyframes are on average more than 10 seconds apart, or the copy or its scene pass fails, the video is sampled once per second as before, so a screen recording with one keyframe a minute keeps per-second detection. The opening frame counts as a change, since a first slide that never moves has no change before it.

**Frames.** Each chosen second is read by its own input seek (`-ss` before `-i`), four at a time, writing the JPEG and the 9x8 grayscale thumbnail. This is the seek the renderer uses, so the writer sees the frame the article will show. A seek past the end of the video stream writes nothing and that second is skipped.

**Revision.** The `sampler` revision is `2`: prepared `scenes` evidence made by revision 1 is not reused, and a job admitted before the upgrade that has not saved its frames fails with `invalid_configuration` and is submitted again.

## Consequences

On the video above, in the production image (ffmpeg 5.1.9), frame selection takes 10 seconds instead of 157; both versions return 40 frames spread over the same material. A picture that appears and disappears between two keyframes is no longer detected, where per-second sampling missed only pictures shorter than a second or two. Detection writes a temporary keyframe file in the attempt workspace, 56 MB for that video, removed before frames are read.

[Candidates](../../packages/adapters/src/article/candidates.ts) · [Subscription preparation](../../packages/adapters/src/subscription-media.ts) · [Revisions](../../packages/sdk/src/routing.ts) · [Article tests](../../packages/adapters/test/article.test.ts)
