import { chmod, lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateBaseUrl } from '@media-ingest/client';

export interface CliConfig {
  baseUrl: string;
  token: string;
  /** From MEDIA_API_TIMEOUT_MS; never saved. */
  timeoutMs?: number;
}
/** Optional request deadline override in milliseconds. */
function timeoutOverride(env: NodeJS.ProcessEnv): number | undefined {
  const value = env.MEDIA_API_TIMEOUT_MS;
  if (value === undefined || value === '') return undefined;
  const timeoutMs = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new Error('MEDIA_API_TIMEOUT_MS must be a positive whole number of milliseconds');
  return timeoutMs;
}
export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME ?? homedir(), '.lilfeel', 'media', 'config.json');
}
export async function loadConfig(env: NodeJS.ProcessEnv = process.env): Promise<CliConfig> {
  let saved: Partial<CliConfig> = {};
  try {
    saved = JSON.parse(await readFile(configPath(env), 'utf8')) as Partial<CliConfig>;
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'))
      throw new Error('Cannot read media configuration; repair it with media setup');
  }
  const baseUrl = env.MEDIA_API_URL ?? saved.baseUrl;
  const token = env.MEDIA_API_TOKEN ?? saved.token;
  if (typeof baseUrl !== 'string' || typeof token !== 'string' || !token.trim())
    throw new Error(
      'Set MEDIA_API_URL and MEDIA_API_TOKEN, or run media setup --url <URL> --token-stdin',
    );
  const normalizedUrl = validateBaseUrl(baseUrl);
  if (
    env.MEDIA_API_URL !== undefined &&
    env.MEDIA_API_TOKEN === undefined &&
    (typeof saved.baseUrl !== 'string' || normalizedUrl !== validateBaseUrl(saved.baseUrl))
  )
    throw new Error('Set MEDIA_API_TOKEN when overriding the saved API URL');
  const timeoutMs = timeoutOverride(env);
  return { baseUrl: normalizedUrl, token, ...(timeoutMs ? { timeoutMs } : {}) };
}
export async function saveConfig(
  config: CliConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const path = configPath(env);
  const baseUrl = validateBaseUrl(config.baseUrl);
  if (!config.token.trim() || /[\r\n]/u.test(config.token))
    throw new Error('Token must be nonempty and contain no line breaks');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    if ((await lstat(path)).isSymbolicLink())
      throw new Error('Refusing to replace a symlinked configuration');
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'))
      throw error;
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ baseUrl, token: config.token }, null, 2)}\n`, {
    mode: 0o600,
    flag: 'wx',
  });
  await rename(temporary, path);
  await chmod(path, 0o600);
  return path;
}
