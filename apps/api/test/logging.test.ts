import { describe, expect, it } from 'vitest';
import { MediaError } from '@media-ingest/sdk';
import { CommandError } from '../../../packages/adapters/src/command-error.js';
import { errorFields, jobFailureLog, operationalErrorLog } from '../src/logging.js';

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
});
