import { GoogleAuth } from 'google-auth-library';
import { MediaError } from '@media-ingest/sdk';

const scopes = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/drive.readonly',
];
// One client per credentials object keeps the library's token cache across calls.
const clients = new WeakMap<object, GoogleAuth>();
let defaultClient: GoogleAuth | undefined;

function client(credentials?: Record<string, unknown>): GoogleAuth {
  if (!credentials) return (defaultClient ??= new GoogleAuth({ scopes }));
  let auth = clients.get(credentials);
  if (!auth) clients.set(credentials, (auth = new GoogleAuth({ credentials, scopes })));
  return auth;
}

function httpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const status =
    'status' in error
      ? error.status
      : 'response' in error && error.response && typeof error.response === 'object'
        ? (error.response as { status?: unknown }).status
        : undefined;
  return typeof status === 'number' ? status : undefined;
}

/**
 * A failure inside the library before any request: an incomplete credentials object or a key
 * the crypto layer cannot read. Network failures and HTTP answers never match.
 */
function invalidCredentials(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: unknown }).code;
  if (typeof code === 'string' && /^ERR_(OSSL|CRYPTO)_/u.test(code)) return true;
  return /^(The incoming JSON object|Must pass in a JSON object|Cannot sign data without)/u.test(
    error.message,
  );
}

export interface GoogleTokenOptions {
  /** Abandons the wait; the library may finish and cache the token in the background. */
  signal?: AbortSignal;
  /** Who needs the token, which selects the error codes. Defaults to `provider`. */
  use?: 'provider' | 'source';
}

/**
 * An access token from `GOOGLE_SERVICE_ACCOUNT_JSON` or application default credentials. Missing
 * or rejected credentials are `<use>_not_configured`; other failures are `<use>_unavailable`.
 */
export async function googleAccessToken(
  credentials?: Record<string, unknown>,
  { signal, use = 'provider' }: GoogleTokenOptions = {},
): Promise<string> {
  signal?.throwIfAborted();
  const notConfigured = (message: string, status?: number) =>
    new MediaError(`${use}_not_configured`, message, false, {
      setting: 'GOOGLE_SERVICE_ACCOUNT_JSON',
      ...(status === undefined ? {} : { httpStatus: status }),
    });
  let token: string | null | undefined;
  try {
    const pending = client(credentials).getAccessToken();
    token = signal
      ? await new Promise<string | null | undefined>((resolve, reject) => {
          const abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
          pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
        })
      : await pending;
  } catch (error) {
    if (signal?.aborted) throw error;
    const status = httpStatus(error);
    // The token endpoint answers 400/401 for a revoked, malformed or unknown key; 408 and 429
    // are transient and stay retryable.
    if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429)
      throw notConfigured('Google rejected the configured credentials', status);
    if (status === undefined && !credentials)
      throw notConfigured('Google credentials are not configured');
    if (status === undefined && invalidCredentials(error))
      throw notConfigured('The configured Google credentials are incomplete or unreadable');
    throw new MediaError(
      `${use}_unavailable`,
      'Google token request failed',
      true,
      status === undefined ? { reason: 'token_request' } : { httpStatus: status },
    );
  }
  if (!token) throw notConfigured('Google credentials did not yield an access token');
  return token;
}
