import { z } from 'zod';
import { validateClient } from './clients.js';

/** Stored auth records, keyed in the store by the prefix before the first colon. */
export const grantSchema = z.strictObject({
  clientId: z.string().min(1),
  redirectUri: z.string().min(1),
  challenge: z.string().min(1),
  resource: z.string().min(1),
  scopes: z.array(z.string()),
  state: z.string(),
});
export type Grant = z.infer<typeof grantSchema>;

export const consentSchema = z.strictObject({
  grant: grantSchema,
  clientName: z.string(),
  browserSecret: z.string().min(1),
});
export type Consent = z.infer<typeof consentSchema>;

export const tokenSchema = z.strictObject({
  resource: z.string().min(1),
  scopes: z.array(z.string()),
  expiresAt: z.number(),
});
export type Token = z.infer<typeof tokenSchema>;

/** Parses a record read from the store; a missing record stays null, a malformed one throws. */
export function storedRecord<T>(schema: z.ZodType<T>, value: unknown): T | null {
  return value === null ? null : schema.parse(value);
}

const schemas: Record<string, z.ZodType> = {
  consent: consentSchema,
  code: grantSchema,
  token: tokenSchema,
};

function readEntry(kind: string, value: unknown) {
  if (kind === 'client') {
    const { client_id } = z.looseObject({ client_id: z.string().min(1) }).parse(value);
    return validateClient(value, client_id);
  }
  const schema = schemas[kind];
  if (!schema) throw new Error('Unknown auth record kind');
  return schema.parse(value);
}

/**
 * Describes each stored auth entry this version cannot read, by record kind only: keys are
 * credential hashes and stay out of logs.
 */
export function unreadableAuthEntries(entries: Array<{ key: string; value: unknown }>): string[] {
  const failures: string[] = [];
  for (const { key, value } of entries) {
    const kind = key.includes(':') ? key.slice(0, key.indexOf(':')) : 'unprefixed';
    try {
      readEntry(kind, value);
    } catch (error) {
      failures.push(
        `auth ${kind} entry: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return failures;
}
