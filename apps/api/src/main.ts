import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { fallbackReasonSchema } from '@media-ingest/contracts';
import { MediaSdk } from '@media-ingest/sdk';
import {
  createDatabase,
  PostgresJobRepository,
  PostgresDefaults,
  PostgresJobRetention,
  PostgresAuthStore,
  NodeEvidenceBlobs,
  NodeMedia,
  NodeArticles,
  NodeSources,
  LocalTranscriber,
  PostgresFrameStore,
  loadSherpaRecognizer,
  NodeProviders,
  LATEST_MIGRATION_VERSION,
  removeStaleCredentialLocks,
  removeStaleWorkspaces,
  SubscriptionAgents,
} from '@media-ingest/adapters';
import { createApplication } from './application.js';
import { drainAll, startMaintenance } from './background.js';
import { loadConfig } from './config.js';
import { createUploadStorage } from './upload-storage.js';
import { jobEventLog, jobFailureLog, operationalErrorLog } from './logging.js';

const config = loadConfig();
const sql = createDatabase(config.DATABASE_URL, 10, (error) =>
  console.error(operationalErrorLog('database_connection_failed', error)),
);
// Migrations are an explicit deployment step, never a side effect of a request or startup.
await sql.selectFrom('media_v3.jobs').select('id').limit(0).execute();
const migration = await sql
  .selectFrom('media_v3.migrations')
  .select('version')
  .orderBy('version', 'desc')
  .limit(1)
  .executeTakeFirst();
if (migration?.version !== LATEST_MIGRATION_VERSION)
  throw new Error(`Apply migrations through ${LATEST_MIGRATION_VERSION} before starting the API`);
const credentials = config.GOOGLE_SERVICE_ACCOUNT_JSON;
const workRoot = join(config.MEDIA_WORK_ROOT, 'v3');
const { files, retention } = createUploadStorage(sql, workRoot);
const blobs = new NodeEvidenceBlobs(workRoot);
const repository = new PostgresJobRepository(sql, undefined, retention);
// Leftovers from an earlier process: attempt workspaces whose lease no process holds, and this
// host's provably stale credential locks. Another live process keeps its own workspaces. No
// subscription call runs yet and one API process owns this container's temporary directory
// (ADR 0017), so every subscription temporary workspace is a leftover.
const swept = await removeStaleWorkspaces({
  workRoot,
  isLive: ({ ownerId, jobId, attempt }) => repository.holdsLease(ownerId, jobId, attempt),
  tmpMinAgeMs: 0,
});
if (swept.attempts || swept.temporary)
  console.log(JSON.stringify({ level: 'info', event: 'workspaces_swept', ...swept }));
const clearedLocks = await removeStaleCredentialLocks([
  config.MEDIA_CODEX_HOME,
  config.MEDIA_CLAUDE_HOME,
]);
if (clearedLocks.length)
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'credential_locks_cleared',
      count: clearedLocks.length,
    }),
  );
const media = new NodeMedia({ files });
const sources = new NodeSources({
  files,
  maxDownloadBytes: config.MEDIA_MAX_DOWNLOAD_BYTES,
  preferredDownloadBytes: config.MEDIA_PREFERRED_DOWNLOAD_BYTES,
  allowWebExtraction: config.MEDIA_ALLOW_WEB_EXTRACTION,
  timeoutMs: config.MEDIA_DOWNLOAD_TIMEOUT_MS,
  googleCredentials: credentials,
  telegramBaseUrl: config.TELEGRAM_PROXY_URL,
  telegramToken: config.TELEGRAM_PROXY_TOKEN,
  ytDlpAllowedHosts: config.YT_DLP_ALLOWED_HOSTS?.split(',')
    .map((host) => host.trim())
    .filter(Boolean),
  ytDlpCookiesPath: config.YT_DLP_COOKIES_PATH,
  ytDlpCookiesFromBrowser: config.YT_DLP_COOKIES_FROM_BROWSER,
  ytDlpAuth: config.YT_DLP_AUTH_JSON,
  ytDlpSites: config.YT_DLP_SITES_JSON,
});
// One recognizer per process, loaded by the first local transcription. Subscription
// understanding, article jobs and the `local` provider share it and its decode limit.
const asrModelDir = config.MEDIA_ASR_MODEL_DIR;
const transcriber = new LocalTranscriber({
  ...(asrModelDir
    ? { load: () => loadSherpaRecognizer(asrModelDir, config.MEDIA_ASR_THREADS) }
    : {}),
  concurrency: config.MEDIA_ASR_CONCURRENCY,
});
const subscription = {
  codexHome: config.MEDIA_CODEX_HOME,
  claudeHome: config.MEDIA_CLAUDE_HOME,
  codexPath: config.MEDIA_CODEX_PATH,
  claudePath: config.MEDIA_CLAUDE_PATH,
  timeoutMs: config.MEDIA_SUBSCRIPTION_TIMEOUT_MS,
  articleTimeoutMs: config.MEDIA_ARTICLE_TIMEOUT_MS,
  transcriber,
};
const provider = new NodeProviders({
  timeoutMs: config.MEDIA_PROVIDER_TIMEOUT_MS,
  ...(config.MEDIA_ALLOW_METERED_PROVIDERS
    ? {
        openaiApiKey: config.OPENAI_API_KEY,
        geminiApiKey: config.GEMINI_API_KEY,
        googleCredentials: credentials,
        googleProject: config.GOOGLE_PROJECT_ID,
        googleRecognizer: config.GOOGLE_SPEECH_RECOGNIZER,
      }
    : {}),
  geminiYoutubeUrls: config.MEDIA_GEMINI_YOUTUBE_URLS,
  subscription,
  models: {
    openai: config.MEDIA_OPENAI_MODEL,
    geminiTranscription: config.MEDIA_GEMINI_TRANSCRIPTION_MODEL,
    geminiUnderstanding: config.MEDIA_GEMINI_UNDERSTANDING_MODEL,
    googleSpeech: config.MEDIA_GOOGLE_SPEECH_MODEL,
    translation: config.MEDIA_TRANSLATION_MODEL,
    codexUnderstanding: config.MEDIA_CODEX_MODEL,
    codexAudio: config.MEDIA_CODEX_AUDIO_MODEL,
    claudeUnderstanding: config.MEDIA_CLAUDE_MODEL,
  },
});
const frames = new PostgresFrameStore(sql, workRoot);
const counters = new Set([
  'caption_hit',
  'caption_miss',
  ...fallbackReasonSchema.options.map((reason) => `caption_${reason}`),
  'transcript_hit',
  'visuals_hit',
  'downloaded_bytes',
  'asr_ms',
  'candidates',
  'reasoning_calls',
  'wall_ms',
  'retries',
]);
const agents = new SubscriptionAgents(subscription);
const sdk = new MediaSdk({
  checkSubscription: (provider, signal) => agents.check(provider, signal),
  blobs,
  counter(name, value) {
    if (counters.has(name) && Number.isFinite(value))
      console.log(JSON.stringify({ level: 'info', event: 'media_counter', name, value }));
  },
  defaults: new PostgresDefaults(sql),
  repository,
  sources,
  media,
  provider,
  article: new NodeArticles({ files, frames, subscription }),
  chunkConcurrency: config.MEDIA_CHUNK_CONCURRENCY,
  onCleanupError: (error) => console.error(operationalErrorLog('workspace_cleanup_failed', error)),
  onProcessingError: (jobId, error, failure) => {
    agents.observe(failure);
    console.error(jobFailureLog(jobId, error, failure));
  },
  onJobEvent: (event) => {
    if (event.type === 'completed' || event.type === 'lease_lost' || event.type === 'canceled')
      console.log(jobEventLog(event));
  },
});
const authStore = new PostgresAuthStore(sql);
const UPLOAD_BATCH = 32;
const JOB_EXPIRY_BATCH = 100;
const FRAME_SWEEP_BATCH = 100;
const jobRetention = new PostgresJobRetention(sql, retention);
const application = createApplication({
  sdk,
  sources,
  media,
  files,
  frames,
  agents,
  authStore,
  jobRetention,
  publicUrl: config.MEDIA_PUBLIC_URL,
  internalHosts: config.MEDIA_INTERNAL_HOSTS,
  ownerToken: config.MEDIA_OWNER_TOKEN,
  logger: (error, context) => console.error(operationalErrorLog('request_failed', error, context)),
});
const maintenance = startMaintenance({
  cleanUploads: drainAll(() => retention.drain(UPLOAD_BATCH), UPLOAD_BATCH),
  expireJobs: drainAll(() => jobRetention.drain(), JOB_EXPIRY_BATCH),
  pruneAuth: () => authStore.prune(),
  sweepFrames: drainAll(() => frames.sweep(FRAME_SWEEP_BATCH), FRAME_SWEEP_BATCH),
  sweepEvidence: async () => {
    await repository.sweepEvidence();
    await blobs.sweep(sql);
  },
  intervalMs: config.MEDIA_MAINTENANCE_INTERVAL_MS,
  onError: (task, error) =>
    console.error(operationalErrorLog('maintenance_failed', error, { task })),
});
const abort = new AbortController();
// Idle workers issue no queries until a submission/retry wakes them or the fallback poll fires,
// so a scale-to-zero database (Neon suspends after 5 idle minutes) can suspend.
const workers = sdk.runWorkers({
  workers: config.MEDIA_WORKERS,
  idlePollMs: config.MEDIA_WORKER_IDLE_POLL_MS,
  signal: abort.signal,
  onIdle: () => maintenance.workersIdle(),
  onError: (error) => console.error(operationalErrorLog('worker_failed', error)),
});
const server = serve(
  { fetch: application.app.fetch, hostname: config.MEDIA_HOST, port: config.MEDIA_PORT },
  () => console.log(`Media API listening on port ${config.MEDIA_PORT}`),
);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  abort.abort();
  const deadline = setTimeout(() => process.exit(1), 30000);
  deadline.unref();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await workers.catch(() => {});
  await maintenance.stop();
  await application.close();
  await sql.destroy();
  clearTimeout(deadline);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
