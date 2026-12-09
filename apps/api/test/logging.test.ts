import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MediaError } from '@media-ingest/sdk';
import { CommandError } from '../../../packages/adapters/src/command-error.js';
import { errorFields, jobEventLog, jobFailureLog, operationalErrorLog } from '../src/logging.js';

describe('job failure log', () => {
  it('writes one JSON line with the recorded failure and no foreign error text', () => {
    const failure = {
      code: 'provider_invalid_output',
      message: 'google-gemini returned unusable output: response is not valid JSON',
      retryable: true,
      details: {
        stage: 'processing',
        attempt: 2,
        provider: 'google-gemini',
        model: 'gemini-2.5-flash',
        chunkIndex: 7,
        chunkStartMs: 4_200_000,
        chunkEndMs: 4_800_000,
        finishReason: 'STOP',
        outputTokens: 5012,
        parseErrorPosition: 11848,
        errorName: 'SyntaxError',
      },
    };
    const error = new MediaError(failure.code, failure.message, true, failure.details);
    const line = jobFailureLog('job-1', error, failure);
    expect(line).not.toContain('\n');
    expect(JSON.parse(line)).toEqual({
      level: 'error',
      event: 'job_failed',
      jobId: 'job-1',
      code: 'provider_invalid_output',
      retryable: true,
      message: failure.message,
      ...failure.details,
    });
    const unknown = JSON.parse(
      jobFailureLog(
        'job-2',
        new SyntaxError('Unexpected token in {"text":"private transcript"} at https://x.test?k=1'),
        { code: 'processing_failed', message: 'Media processing failed', retryable: true },
      ),
    );
    expect(unknown).toEqual({
      level: 'error',
      event: 'job_failed',
      jobId: 'job-2',
      code: 'processing_failed',
      retryable: true,
      errorName: 'SyntaxError',
    });
  });

  it('adds a system error code for foreign failures, never their message', () => {
    const disk = Object.assign(new Error('ENOSPC: no space left, write /srv/private/token-123'), {
      code: 'ENOSPC',
    });
    const job = JSON.parse(
      jobFailureLog('job-3', disk, { code: 'processing_failed', message: 'x', retryable: true }),
    );
    expect(job).toMatchObject({ errorName: 'Error', errorCode: 'ENOSPC' });
    expect(JSON.stringify(job)).not.toContain('private');
    const network = new TypeError('fetch failed https://user:secret@example.com', {
      cause: Object.assign(new Error('socket'), { code: 'ECONNRESET' }),
    });
    expect(errorFields(network)).toEqual({ errorName: 'TypeError', errorCode: 'ECONNRESET' });
    // Codes outside the system/driver shape could carry content; they are dropped.
    expect(
      errorFields(Object.assign(new Error('x'), { code: 'https://secret.example/a' })),
    ).toEqual({ errorName: 'Error' });
    expect(errorFields('string failure')).toEqual({ errorName: 'UnknownError' });
    // A failed tool reports how it ended, never its arguments or output.
    const ffmpeg = new CommandError('ffmpeg', 1, null, false, false, {
      stderr: 'https://private.example/source.mp4: Invalid data',
    });
    expect(errorFields(ffmpeg)).toEqual({
      errorName: 'CommandError',
      tool: 'ffmpeg',
      exitCode: '1',
      timedOut: false,
      missing: false,
    });
    expect(errorFields(new CommandError('yt-dlp', null, 'SIGKILL', true, false))).toMatchObject({
      tool: 'yt-dlp',
      timedOut: true,
    });
    expect(errorFields(new MediaError('source_timeout', 'Download timed out', true))).toEqual({
      errorName: 'MediaError',
      code: 'source_timeout',
      message: 'Download timed out',
      retryable: true,
    });
  });

  it('writes operational failures as one JSON line with context', () => {
    const outage = Object.assign(new Error('connect ECONNREFUSED postgres://u:pw@db'), {
      code: 'ECONNREFUSED',
    });
    const line = operationalErrorLog('maintenance_failed', outage, { task: 'uploads' });
    expect(JSON.parse(line)).toEqual({
      level: 'error',
      event: 'maintenance_failed',
      task: 'uploads',
      errorName: 'Error',
      errorCode: 'ECONNREFUSED',
    });
    expect(line).not.toContain('pw@db');
    expect(JSON.parse(operationalErrorLog('worker_failed', outage))).not.toHaveProperty('task');
  });

  it('never leaks arbitrary secret strings from foreign error messages or malformed codes', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9]{10,32}$/).map((token) => `tok_${token}`),
        fc.stringMatching(/^[a-z]{3,10}$/),
        (secret, host) => {
          const err = Object.assign(
            new Error(`failed fetching https://user:${secret}@${host}.internal/private`),
            { code: `secret_${secret}` },
          );
          const opLine = operationalErrorLog('request_failed', err);
          const jobLine = jobFailureLog('job-9', err, {
            code: 'processing_failed',
            message: 'Media processing failed',
            retryable: true,
          });
          expect(opLine).not.toContain(secret);
          expect(opLine).not.toContain('\n');
          expect(jobLine).not.toContain(secret);
          expect(jobLine).not.toContain('\n');
          expect(() => JSON.parse(opLine)).not.toThrow();
          expect(() => JSON.parse(jobLine)).not.toThrow();
        },
      ),
      { numRuns: 150 },
    );
  });

  it('formats job lifecycle events as structured single-line JSON with warn level on lease loss', () => {
    const completed = JSON.parse(
      jobEventLog({
        type: 'completed',
        jobId: 'job-1',
        attempt: 1,
        kind: 'transcription',
        provider: 'openai',
        durationMs: 420,
        cached: false,
        totalChunks: 2,
      }),
    );
    expect(completed).toEqual({
      level: 'info',
      event: 'job_completed',
      jobId: 'job-1',
      attempt: 1,
      kind: 'transcription',
      provider: 'openai',
      durationMs: 420,
      cached: false,
      totalChunks: 2,
    });
    const lost = JSON.parse(
      jobEventLog({
        type: 'lease_lost',
        jobId: 'job-2',
        attempt: 2,
        stage: 'processing',
        durationMs: 60_000,
      }),
    );
    expect(lost).toEqual({
      level: 'warn',
      event: 'job_lease_lost',
      jobId: 'job-2',
      attempt: 2,
      stage: 'processing',
      durationMs: 60_000,
    });
  });
});
