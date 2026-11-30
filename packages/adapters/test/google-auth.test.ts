import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ created: vi.fn(), token: vi.fn() }));
vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    constructor(options: unknown) {
      mocks.created(options);
    }
    getAccessToken = mocks.token;
  },
}));
import { googleAccessToken } from '../src/google-auth.js';

afterEach(() => vi.resetAllMocks());

describe('Google access tokens', () => {
  it('keeps one client per credentials object so the library caches tokens', async () => {
    mocks.token.mockResolvedValue('token');
    const first = { client_email: 'a@example.iam' };
    const second = { client_email: 'b@example.iam' };
    for (const credentials of [first, first, second, second, undefined, undefined])
      expect(await googleAccessToken(credentials)).toBe('token');
    expect(mocks.created).toHaveBeenCalledTimes(3);
  });
  it('stops waiting when the caller aborts', async () => {
    mocks.token.mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();
    const pending = googleAccessToken({ key: 'hanging' }, { signal: controller.signal });
    controller.abort(new Error('deadline'));
    await expect(pending).rejects.toThrow('deadline');
    await expect(
      googleAccessToken({ key: 'hanging' }, { signal: controller.signal }),
    ).rejects.toThrow('deadline');
  });
  it('maps missing, rejected and unreachable credentials to stable codes', async () => {
    mocks.token.mockResolvedValueOnce(null);
    await expect(googleAccessToken({ key: 'a' })).rejects.toMatchObject({
      code: 'provider_not_configured',
      retryable: false,
      details: { setting: 'GOOGLE_SERVICE_ACCOUNT_JSON' },
    });
    mocks.token.mockRejectedValueOnce(new Error('Could not load the default credentials'));
    await expect(googleAccessToken(undefined, { use: 'source' })).rejects.toMatchObject({
      code: 'source_not_configured',
    });
    mocks.token.mockRejectedValueOnce(
      Object.assign(new Error('invalid_grant'), { response: { status: 400 } }),
    );
    await expect(googleAccessToken({ key: 'b' })).rejects.toMatchObject({
      code: 'provider_not_configured',
      details: { httpStatus: 400 },
    });
    mocks.token.mockRejectedValueOnce(
      Object.assign(new Error('rate limited'), { response: { status: 429 } }),
    );
    await expect(googleAccessToken({ key: 'throttled' })).rejects.toMatchObject({
      code: 'provider_unavailable',
      retryable: true,
      details: { httpStatus: 429 },
    });
    mocks.token.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { status: 503 }));
    await expect(googleAccessToken({ key: 'c' }, { use: 'source' })).rejects.toMatchObject({
      code: 'source_unavailable',
      retryable: true,
      details: { httpStatus: 503 },
    });
    mocks.token.mockRejectedValueOnce(new Error('socket hang up'));
    await expect(googleAccessToken({ key: 'd' })).rejects.toMatchObject({
      code: 'provider_unavailable',
      retryable: true,
    });
    // A JSON object that is not a usable service account fails the same way every time.
    for (const failure of [
      new Error('The incoming JSON object does not contain a client_email field'),
      Object.assign(new Error('error:1E08010C:DECODER routines::unsupported'), {
        code: 'ERR_OSSL_UNSUPPORTED',
      }),
    ]) {
      mocks.token.mockRejectedValueOnce(failure);
      await expect(googleAccessToken({ key: 'e' }, { use: 'source' })).rejects.toMatchObject({
        code: 'source_not_configured',
        retryable: false,
        message: 'The configured Google credentials are incomplete or unreadable',
        details: { setting: 'GOOGLE_SERVICE_ACCOUNT_JSON' },
      });
    }
  });
});
