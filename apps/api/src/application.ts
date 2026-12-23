import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { PostgresJobRetention } from '@media-ingest/adapters';
import { publicError } from './errors.js';
import { createAuth, type AuthStore, type Identity } from './auth/index.js';
import { contractHash, createDispatcher, type OperationDependencies } from './operations.js';
import { createMediaMcpHandler } from './mcp.js';
import { createRestRoutes } from './rest.js';
import { adminContentSecurityPolicy, adminPage } from './admin-page.js';

export { contractHash };
export interface ApplicationOptions extends OperationDependencies {
  authStore: AuthStore;
  jobRetention: Pick<PostgresJobRetention, 'clearFailed'>;
  publicUrl: string;
  /** Extra `Host` values accepted besides the public one: names other containers reach this API by. */
  internalHosts?: readonly string[];
  ownerToken: string;
  /** Receives failures that are not service-classified; log them with `operationalErrorLog`. */
  logger?: (error: unknown, context?: { requestId: string }) => void;
}

const safeRequestId = /^[A-Za-z0-9._-]{1,64}$/;

export function createApplication(options: ApplicationOptions) {
  const { origin, host } = new URL(options.publicUrl);
  const hosts = new Set([host, ...(options.internalHosts ?? [])]);
  const auth = createAuth({
    publicUrl: options.publicUrl,
    ownerToken: options.ownerToken,
    store: options.authStore,
  });
  const app = new Hono<{ Variables: { identity: Identity; requestId: string } }>();
  const report = options.logger ?? (() => {});
  const dispatch = createDispatcher(options);
  const mcp = createMediaMcpHandler(dispatch, (error) => report(error));

  app.use('*', async (c, next) => {
    const incoming = c.req.header('x-request-id');
    const requestId = incoming && safeRequestId.test(incoming) ? incoming : randomUUID();
    c.set('requestId', requestId);
    c.header('x-request-id', requestId);
    // Trust the configured public authority and operator-listed internal names, never arbitrary
    // forwarded host headers. Issuer and consent URLs always derive from the public URL.
    const requestHost = c.req.header('host');
    // Host names are case-insensitive; the configured ones are lower case.
    if (c.req.path !== '/healthz' && requestHost && !hosts.has(requestHost.toLowerCase()))
      return c.json({ error: { code: 'invalid_host', message: 'Invalid Host' } }, 403);
    c.header('x-content-type-options', 'nosniff');
    c.header('cache-control', 'no-store');
    await next();
    return;
  });
  // No database query here: the image HEALTHCHECK polls every 30 s and would keep Neon awake (ADR 0013).
  app.get('/healthz', (c) => c.json({ status: 'ok' }));
  app.get('/', (c) => c.redirect('/admin'));
  // A job page is the admin page; its script reads the job ID from the path after sign-in.
  for (const path of ['/admin', '/admin/jobs/:id'])
    app.get(path, (c) => {
      c.header('content-security-policy', adminContentSecurityPolicy);
      c.header('x-frame-options', 'DENY');
      c.header('referrer-policy', 'no-referrer');
      return c.html(adminPage());
    });
  app.get('/admin/client.js', async (c) => {
    c.header('content-type', 'text/javascript; charset=utf-8');
    return c.body(await readFile(new URL('../dist/admin-client.js', import.meta.url), 'utf8'));
  });
  app.use('*', async (c, next) => {
    const response = await auth.handle(c.req.raw);
    if (response) return response;
    await next();
    return;
  });
  app.use('*', async (c, next) => {
    const requestOrigin = c.req.header('origin');
    if (requestOrigin && requestOrigin !== origin)
      return c.json({ error: { code: 'invalid_origin', message: 'Invalid Origin' } }, 403);
    await next();
    return;
  });
  app.use('*', async (c, next) => {
    const resource = c.req.path === '/mcp' ? `${origin}/mcp` : origin;
    const identity = await auth.authenticate(c.req.raw, resource);
    if (!identity) return auth.challenge(resource);
    c.set('identity', identity);
    await next();
    return;
  });
  app.use(
    '*',
    bodyLimit({
      maxSize: 46 * 1024 * 1024,
      onError: (c) =>
        c.json({ error: { code: 'payload_too_large', message: 'Request is too large' } }, 413),
    }),
  );
  app.on(['PUT', 'DELETE'], '/admin/*', async (c, next) => {
    if (!c.get('identity').isOwner)
      return c.json({ error: { code: 'forbidden', message: 'Owner token required' } }, 403);
    await next();
    return;
  });
  app.put('/admin/settings', async (c) => {
    if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
      return c.json(
        { error: { code: 'invalid_input', message: 'Expected application/json' } },
        415,
      );
    const input: unknown = await c.req.json().catch(() => null);
    return c.json(await options.sdk.updateDefaults(input));
  });
  app.delete('/admin/failed-jobs/:id?', async (c) => {
    const id = z.uuid().optional().parse(c.req.param('id'));
    return c.json({
      cleared: await options.jobRetention.clearFailed(c.get('identity').ownerId, id),
    });
  });
  app.all('/mcp', async (c) => {
    const identity = c.get('identity');
    return mcp.fetch(c.req.raw, {
      authInfo: {
        token: 'verified',
        clientId: 'media-client',
        scopes: identity.scopes,
        extra: { ownerId: identity.ownerId },
      },
    });
  });
  app.route('/', createRestRoutes(dispatch));
  app.onError((thrown, c) => {
    const { status, error, report: unexpected } = publicError(thrown);
    if (unexpected) report(thrown, { requestId: c.get('requestId') });
    return c.json({ error }, status);
  });
  return { app, dispatch, close: () => mcp.close() };
}
