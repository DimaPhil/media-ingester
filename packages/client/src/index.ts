import { createHash } from 'node:crypto';
import {
  contractDocument,
  isBinaryOperation,
  operations,
  type Input,
  type OperationId,
  type Output,
} from '@media-ingest/contracts';

export class MediaClientError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly code?: string,
    /** The server's own verdict on whether repeating the request can succeed. */
    public readonly retryable?: boolean,
  ) {
    super(message);
    this.name = 'MediaClientError';
  }
}

export function validateBaseUrl(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash)
    throw new MediaClientError('API URL must not contain credentials, a query, or a fragment');
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  )
    throw new MediaClientError('Use HTTPS for a remote API; HTTP is allowed only on loopback');
  return url.href.replace(/\/$/, '');
}

export interface MediaClientOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  /** Deadline for a request without a large body; request bodies extend it (default 120 s). */
  timeoutMs?: number;
}

export const DEFAULT_TIMEOUT_MS = 120_000;
/** Slowest sustained upload rate a request body is given time for: 100 kB/s. */
const MIN_BODY_BYTES_PER_MS = 100;

const httpErrorMessages: Partial<Record<number, string>> = {
  401: 'Authentication failed; check MEDIA_API_TOKEN.',
  403: 'Access denied.',
  404: 'Resource not found.',
  409: 'Conflict; inspect the job or idempotency key.',
};

/** Local explanations of the service's error codes; the server's own text is never shown. */
const codeMessages: Partial<Record<string, string>> = {
  invalid_request:
    'The server rejected the request; check the options and provider with media methods.',
  unsupported_translation:
    'This provider cannot translate; omit --target-language or choose a provider that supports translation.',
  provider_not_configured:
    'The server is not configured for this provider; choose another provider or ask the operator to configure it.',
  source_not_configured:
    'The server is not configured for this source; the operator must fix its settings.',
  source_not_found: 'The source media was not found or was removed.',
  source_auth_required: 'The source needs sign-in or permission the server lacks.',
  source_unavailable: 'The source could not be reached or refused the request.',
  source_timeout: 'The source did not finish in time.',
  unsupported_source: 'This source address is not supported.',
  media_too_large: 'The media exceeds the size limit for this operation.',
  invalid_media: 'The media is not readable.',
};

/**
 * The service's machine-readable code and retry verdict, if the body carries them. Nothing else
 * is read: a message could carry text from elsewhere into an agent's context.
 */
async function serverError(response: Response): Promise<{ code?: string; retryable?: boolean }> {
  try {
    const body = (await response.json()) as { error?: Record<string, unknown> } | null;
    const { code, retryable } = body?.error ?? {};
    return {
      ...(typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(code) ? { code } : {}),
      ...(typeof retryable === 'boolean' ? { retryable } : {}),
    };
  } catch {
    return {};
  }
}

async function readResponse<K extends OperationId>(
  id: K,
  input: Record<string, unknown>,
  response: Response,
): Promise<Output<K>> {
  if (!response.ok) {
    // Never reflect arbitrary server response bodies: they may contain credentials or upstream
    // payloads. Only a strictly shaped code and retry flag are kept; the message is chosen locally.
    const { code, retryable } = await serverError(response);
    const hint =
      code === 'invalid_input'
        ? `The server rejected the ${id} input; check it with media schema ${id}.`
        : ((code && codeMessages[code]) ??
          httpErrorMessages[response.status] ??
          `API returned HTTP ${response.status}.`);
    throw new MediaClientError(hint, response.status, code ?? 'http_error', retryable);
  }
  let value: unknown;
  try {
    // A binary operation's REST body is the bytes; the client returns the catalog's JSON form.
    value = isBinaryOperation(id)
      ? {
          ...input,
          contentType: response.headers.get('content-type')?.split(';')[0]?.trim(),
          data: Buffer.from(await response.arrayBuffer()).toString('base64'),
        }
      : await response.json();
  } catch {
    throw new MediaClientError('API returned invalid JSON', response.status, 'invalid_response');
  }
  const parsed = operations[id].output.safeParse(value);
  if (!parsed.success)
    throw new MediaClientError(
      `API response does not match the ${id} contract`,
      response.status,
      'invalid_response',
    );
  return parsed.data as Output<K>;
}

/** HTTP only. This package deliberately has no dependency on the execution SDK. */
export class MediaClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  readonly contractHash = createHash('sha256')
    .update(JSON.stringify(contractDocument()))
    .digest('hex');

  constructor(options: MediaClientOptions) {
    this.baseUrl = validateBaseUrl(options.baseUrl);
    if (!options.token.trim() || /[\r\n]/u.test(options.token))
      throw new MediaClientError('A nonempty API token is required');
    this.token = options.token;
    this.fetcher = options.fetch ?? globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
      throw new MediaClientError('The request timeout must be a positive number of milliseconds');
    this.timeoutMs = timeoutMs;
  }

  async call<K extends OperationId>(id: K, input: Input<K>): Promise<Output<K>> {
    const operation = operations[id];
    const parsed = operation.input.safeParse(input);
    if (!parsed.success)
      throw new MediaClientError(
        `Invalid ${id} input: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
        undefined,
        'invalid_input',
      );
    // Check each mutation, not once per process: a rolling deployment can change the server.
    if (operation.method !== 'GET') {
      const info = await this.request('info', {});
      if (info.contractHash !== this.contractHash)
        throw new MediaClientError(
          'API contract differs from this CLI/client. Install the CLI release matching the server before writing.',
          undefined,
          'contract_mismatch',
        );
    }
    return this.request(id, parsed.data as Input<K>);
  }

  private async request<K extends OperationId>(id: K, input: Input<K>): Promise<Output<K>> {
    const operation = operations[id];
    const data = input as Record<string, unknown>;
    const pathNames = new Set<string>();
    const path = operation.path.replace(/:([A-Za-z]+)/gu, (_, name: string) => {
      pathNames.add(name);
      return encodeURIComponent(String(data[name]));
    });
    const url = new URL(this.baseUrl + path);
    const fields = Object.entries(data).filter(
      ([key, value]) => !pathNames.has(key) && value !== undefined,
    );
    if (operation.method === 'GET')
      for (const [key, value] of fields) url.searchParams.set(key, String(value));
    // Path parameters travel only in the path, as the OpenAPI document describes.
    const body =
      operation.method !== 'GET' ? JSON.stringify(Object.fromEntries(fields)) : undefined;
    const timeoutMs = this.timeoutMs + Math.ceil((body?.length ?? 0) / MIN_BODY_BYTES_PER_MS);
    // The deadline covers the response body too: a large download can expire while reading.
    const signal = AbortSignal.timeout(timeoutMs);
    const timedOut = () =>
      new MediaClientError(
        `API request timed out after ${Math.round(timeoutMs / 1000)} s; the server may still complete it. Raise MEDIA_API_TIMEOUT_MS on a slow connection.`,
        undefined,
        'timeout',
      );
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: operation.method,
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: isBinaryOperation(id) ? 'image/webp, application/json' : 'application/json',
          'content-type': 'application/json',
          'x-media-contract': this.contractHash,
        },
        ...(body !== undefined ? { body } : {}),
        redirect: 'error',
        signal,
      });
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'TimeoutError'))
        throw timedOut();
      throw new MediaClientError(
        'API request failed. Check the API URL, network, and server availability.',
        undefined,
        'network_error',
      );
    }
    try {
      return await readResponse(id, data, response);
    } catch (error) {
      if (signal.aborted) throw timedOut();
      throw error;
    }
  }
}
