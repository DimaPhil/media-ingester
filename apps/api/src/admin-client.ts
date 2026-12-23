import type {
  HistoryPage,
  Input,
  JobEvent,
  JobView,
  NextStep,
  OperationId,
  Output,
  ProcessedMedia,
  ProcessedMediaSummary,
} from '@media-ingest/contracts';

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error('Missing admin element ' + id);
  return element as T;
}

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

const configuration = JSON.parse(byId('admin-configuration').textContent ?? '{}') as {
  catalog: Record<OperationId, { method: string; path: string }>;
  contractHash: string;
};
const dialog = byId<HTMLDialogElement>('result-dialog');
const saveSettings = byId<HTMLButtonElement>('save-settings');
const reloadSettings = byId<HTMLButtonElement>('reload-settings');
const settingsStatus = byId('settings-status');
const methodFields = byId('methods');
const kinds = ['transcription', 'understanding', 'article'] as const;
type Settings = Output<'methods'>;
type Defaults = Settings['defaults'];
const records = new Map<string, ProcessedMediaSummary>();
let token = '';
let session = 0;
let resultRequest = 0;
let refreshPending = false;
let refreshAgain = false;
let historyPending = false;
let historyExpanded = false;
let renderedHistory = '';
let renderedFailures = '';
let nextBefore: string | null = null;
let polling: ReturnType<typeof setInterval> | undefined;
/** Poll every 4 s while jobs run or wait, otherwise every 30 s; never while the tab is hidden. */
const ACTIVE_POLL_MS = 4000;
const IDLE_POLL_MS = 30_000;
let activeJobs = false;
let lastRefresh = 0;
let requests = new AbortController();
/** The job a `/admin/jobs/<id>` page shows instead of the overview. */
const jobRoute = /^\/admin\/jobs\/([^/]+)\/?$/u.exec(location.pathname);
const jobPageId = jobRoute ? decodeJobId(jobRoute[1]!) : null;
const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;
let jobPending = false;
let jobActive = false;
let renderedJob = '';
let jobTicker: ReturnType<typeof setInterval> | undefined;

/** A malformed escape such as `%ZZ` cannot name a job: the page then says it is not found. */
function decodeJobId(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** A request the service answered with an error status. */
class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
/** The owner token survives reloads in this browser until Sign out or a rejected request. */
const TOKEN_KEY = 'media-ingest.owner-token';

function rememberedToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

function rememberToken(value: string | null) {
  try {
    if (value) localStorage.setItem(TOKEN_KEY, value);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Storage can be blocked; the session still works for this tab.
  }
}

function notice(message: string, error = false) {
  const element = byId('notice');
  element.textContent = message;
  element.className = error ? 'notice error' : 'notice';
  element.hidden = !message;
}

function signOut(message = '') {
  session++;
  resultRequest++;
  requests.abort();
  requests = new AbortController();
  token = '';
  refreshPending = false;
  refreshAgain = false;
  historyPending = false;
  historyExpanded = false;
  renderedHistory = '';
  renderedFailures = '';
  clearInterval(polling);
  records.clear();
  nextBefore = null;
  byId('workspace').hidden = true;
  byId('login').hidden = false;
  byId('sign-out').hidden = true;
  byId('server-version').textContent = '';
  byId('last-refresh').textContent = 'Connecting';
  byId<HTMLInputElement>('owner-token').value = '';
  byId('history-rows').replaceChildren();
  byId('active-jobs').replaceChildren();
  byId('failed-jobs').replaceChildren();
  disarmClear();
  methodFields.replaceChildren();
  settingsStatus.textContent = '';
  saveSettings.disabled = true;
  reloadSettings.disabled = false;
  byId('result-content').replaceChildren();
  byId('result-title').textContent = '';
  byId('result-source').replaceChildren();
  if (dialog.open) dialog.close();
  resetJobPage();
  notice(message, Boolean(message));
}

function call<K extends OperationId>(id: K, input: Input<K>): Promise<Output<K>> {
  return request(configuration.catalog[id], input);
}

async function request<T>(operation: { method: string; path: string }, input: object): Promise<T> {
  const currentSession = session;
  let path = operation.path;
  const parameters = { ...input } as Record<string, unknown>;
  if (path.includes(':id')) {
    path = path.replace(':id', encodeURIComponent(String(parameters.id)));
    delete parameters.id;
  }
  const headers: Record<string, string> = { Authorization: 'Bearer ' + token };
  const options: RequestInit = {
    method: operation.method,
    headers,
    signal: requests.signal,
    credentials: 'omit',
    redirect: 'error',
  };
  if (operation.method === 'GET') {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(parameters)) {
      if (value !== undefined) query.set(key, String(value));
    }
    if (query.size) path += '?' + query.toString();
  } else {
    headers['content-type'] = 'application/json';
    headers['x-media-contract'] = configuration.contractHash;
    options.body = JSON.stringify(parameters);
  }
  const response = await fetch(path, options);
  if (currentSession !== session) throw new DOMException('Session changed', 'AbortError');
  if (response.status === 401) {
    rememberToken(null);
    signOut('Your token was not accepted. Enter the owner API token to reconnect.');
    throw new DOMException('Signed out', 'AbortError');
  }
  if (!response.ok) {
    const fail = (message: string) => new RequestError(response.status, message);
    if (response.status === 403) throw fail('This token does not have the required permission.');
    if (response.status === 409)
      throw fail('The request conflicted. Refresh or reload before retrying.');
    if (response.status === 404) throw fail('This record is no longer available.');
    throw fail('The service could not complete this request. Try again.');
  }
  const value = (await response.json()) as T;
  if (currentSession !== session) throw new DOMException('Session changed', 'AbortError');
  return value;
}

function errorMessage(error: unknown) {
  return error instanceof Error && !(error instanceof TypeError)
    ? error.message
    : 'Cannot reach Media Ingest. Check your connection and try again.';
}

function report(error: unknown) {
  if (error instanceof DOMException && error.name === 'AbortError') return;
  notice(errorMessage(error), true);
}

function shortSource(job: Pick<JobView, 'request'> & { media?: ProcessedMedia['media'] }): string {
  if (job.media) {
    const title = job.media.source.metadata.title;
    if (typeof title === 'string' && title) return title;
    if (job.media.source.fileName) return job.media.source.fileName;
  }
  const source = job.request.source;
  if (source.kind === 'upload') return 'Uploaded media · ' + source.uri.slice(0, 8);
  return source.uri;
}

function kindLabel(kind: string): string {
  if (kind === 'article') return 'Article';
  return kind === 'transcription' ? 'Transcript' : 'Understanding';
}

function renderSettings({ defaults, methods }: Settings) {
  methodFields.replaceChildren();
  for (const kind of kinds) {
    const label = node('label', kindLabel(kind));
    const select = node('select');
    select.name = kind;
    for (const method of methods.filter((item) => item.kind === kind)) {
      const suffix = method.configured ? '' : ' · not configured';
      const name =
        method.billing === 'metered'
          ? '[Metered API] ' + method.provider
          : method.provider + ' · ' + method.billing;
      const choices = [
        method.modes.length ? 'modes: ' + method.modes.join('/') : '',
        method.speech.length ? 'speech: ' + method.speech.join('/') : '',
      ].filter(Boolean);
      const option = node(
        'option',
        [method.provider === 'auto' ? 'auto · YouTube captions then local' : name, ...choices].join(
          ' · ',
        ) + suffix,
      );
      option.value = method.provider;
      option.disabled = !method.configured;
      select.append(option);
    }
    select.value = defaults[kind];
    select.dataset.saved = defaults[kind];
    label.append(select);
    methodFields.append(label);
  }
  updateSaveState();
}

function methodSelects() {
  return Array.from(methodFields.querySelectorAll('select'));
}

function updateSaveState() {
  const fields = methodSelects();
  const valid =
    fields.length === kinds.length &&
    fields.every(
      (field) =>
        field.value === field.dataset.saved ||
        field.options[field.selectedIndex]?.disabled === false,
    );
  saveSettings.disabled = reloadSettings.disabled || !valid;
  settingsStatus.textContent = valid
    ? ''
    : 'Only configured methods can be selected as new defaults.';
}

async function syncSettings(defaults?: Defaults) {
  if (!token || reloadSettings.disabled) return;
  const currentSession = session;
  reloadSettings.disabled = true;
  saveSettings.disabled = true;
  for (const field of methodSelects()) field.disabled = true;
  settingsStatus.textContent = defaults ? 'Saving…' : 'Loading…';
  try {
    const settings = defaults
      ? await request<Settings>({ method: 'PUT', path: '/admin/settings' }, defaults)
      : await call('methods', {});
    if (currentSession !== session) return;
    reloadSettings.disabled = false;
    renderSettings(settings);
    if (defaults && !saveSettings.disabled) settingsStatus.textContent = 'Defaults saved.';
  } catch (error) {
    if (currentSession !== session) return;
    reloadSettings.disabled = false;
    for (const field of methodSelects()) field.disabled = false;
    updateSaveState();
    const action = defaults ? 'save' : 'load';
    settingsStatus.textContent = `Could not ${action} defaults. ${errorMessage(error)}`;
  }
}

function dateLabel(value: string): string {
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(value));
}

function jobLink(id: string, text: string): HTMLAnchorElement {
  const link = node('a', text);
  link.href = '/admin/jobs/' + encodeURIComponent(id);
  return link;
}

function timeLabel(value: string): string {
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(value));
}

/** A span such as 42 s, 2 min 05 s or 1 h 04 min. */
function spanLabel(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return seconds + ' s';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + ' min ' + String(seconds % 60).padStart(2, '0') + ' s';
  return Math.floor(minutes / 60) + ' h ' + String(minutes % 60).padStart(2, '0') + ' min';
}

function durationLabel(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

function empty(title: string, description: string): HTMLElement {
  const element = node('div', undefined, 'empty');
  element.append(node('strong', title), node('span', description));
  return element;
}

function renderActive(running: JobView[], queued: JobView[]) {
  byId('running-count').textContent = String(running.length) + (running.length === 100 ? '+' : '');
  byId('queued-count').textContent = String(queued.length) + (queued.length === 100 ? '+' : '');
  const container = byId('active-jobs');
  container.replaceChildren();
  for (const job of [...running, ...queued]) {
    const row = node('div', undefined, 'job');
    const identity = node('div');
    const title = node('div', undefined, 'job-title');
    title.append(jobLink(job.id, shortSource(job)));
    identity.append(
      title,
      node(
        'div',
        kindLabel(job.request.kind) +
          ' · ' +
          job.request.provider +
          ' · ' +
          dateLabel(job.createdAt),
        'job-meta',
      ),
    );
    const progress = node('div', undefined, 'progress-wrap');
    progress.append(
      node(
        'div',
        job.status === 'queued'
          ? 'Queued'
          : job.totalChunks
            ? job.completedChunks + ' / ' + job.totalChunks + ' chunks'
            : 'Preparing media',
        'progress-label',
      ),
    );
    if (job.status === 'running') {
      const bar = node('progress');
      bar.setAttribute('aria-label', 'Processing progress for ' + shortSource(job));
      bar.max = Math.max(1, job.totalChunks);
      if (job.totalChunks) bar.value = job.completedChunks;
      progress.append(bar);
    }
    row.append(identity, progress);
    container.append(row);
  }
  if (!running.length && !queued.length) {
    container.append(empty('The queue is clear.', 'New jobs will appear here while they process.'));
  }
}

/** Clears one failed job, or all of them, including those past the ten listed. */
function clearFailed(button: HTMLButtonElement, id?: string) {
  button.disabled = true;
  const path = '/admin/failed-jobs' + (id ? '/' + id : '');
  void request<{ cleared: number }>({ method: 'DELETE', path }, {})
    .then(async ({ cleared }) => {
      notice(`Cleared ${cleared} failed ${cleared === 1 ? 'job' : 'jobs'}.`);
      await refresh();
    })
    .catch(report)
    .finally(() => {
      button.disabled = false;
    });
}

function renderFailed(jobs: JobView[]) {
  const signature = JSON.stringify(jobs);
  if (signature === renderedFailures) return;
  renderedFailures = signature;
  byId('failed-count').textContent = String(jobs.length) + (jobs.length === 10 ? '+' : '');
  byId('failures').hidden = jobs.length === 0;
  const container = byId('failed-jobs');
  container.replaceChildren();
  for (const job of jobs) {
    const row = node('div', undefined, 'failure-row');
    const identity = node('div');
    const title = node('div', undefined, 'failure-title');
    const name = node('strong');
    name.append(jobLink(job.id, shortSource(job)));
    title.append(name, node('span', 'Failed', 'badge failed'));
    identity.append(
      title,
      node('div', job.error?.message ?? 'Processing did not complete.', 'failure-message'),
      node('div', job.request.provider + ' · ' + dateLabel(job.updatedAt), 'job-meta'),
    );
    const retry = node('button', 'Retry job');
    retry.type = 'button';
    retry.addEventListener('click', () => {
      retry.disabled = true;
      void call('retry', { id: job.id })
        .then(async () => {
          notice('Job queued for another attempt.');
          await refresh();
        })
        .catch(report)
        .finally(() => {
          retry.disabled = false;
        });
    });
    const clear = node('button', 'Clear');
    clear.type = 'button';
    clear.setAttribute('aria-label', 'Clear failed job ' + shortSource(job));
    clear.addEventListener('click', () => clearFailed(clear, job.id));
    const actions = node('div', undefined, 'failure-actions');
    actions.append(retry, clear);
    row.append(identity, actions);
    container.append(row);
  }
}

function renderHistory() {
  const signature = JSON.stringify([[...records.values()], nextBefore]);
  if (signature === renderedHistory) return;
  renderedHistory = signature;
  const body = byId('history-rows');
  body.replaceChildren();
  for (const record of records.values()) {
    const row = node('tr');
    const media = node('td', undefined, 'media-name');
    const title = node('button', shortSource(record));
    title.type = 'button';
    title.addEventListener('click', () => void openResult(record.id));
    const sourceKind = record.request.source.kind.replaceAll('_', ' ');
    media.append(title, node('span', sourceKind, 'media-sub'));
    const kind = node('td');
    kind.append(node('span', kindLabel(record.request.kind), 'badge ' + record.request.kind));
    const action = node('td');
    const open = node('button', 'Open');
    open.type = 'button';
    open.setAttribute('aria-label', 'Open result for ' + shortSource(record));
    open.addEventListener('click', () => void openResult(record.id));
    const job = jobLink(record.id, 'Job');
    job.className = 'media-sub';
    job.setAttribute('aria-label', 'Job details for ' + shortSource(record));
    action.append(open, job);
    row.append(
      media,
      kind,
      node(
        'td',
        [
          record.request.kind === 'transcription'
            ? (record.provenance?.transcription?.provider ?? record.request.provider)
            : record.request.provider,
          record.provenance?.mode,
          record.cachedFrom || record.provenance?.reused ? 'reused' : '',
        ]
          .filter(Boolean)
          .join(' · '),
        'provider',
      ),
      node('td', dateLabel(record.completedAt), 'no-wrap'),
      action,
    );
    body.append(row);
  }
  byId('history-empty').hidden = records.size > 0;
  byId('history-count').textContent =
    records.size + (records.size === 1 ? ' result' : ' results') + (nextBefore ? ' loaded' : '');
  byId('load-more').hidden = !nextBefore;
}

async function loadOlderHistory() {
  if (historyPending || !nextBefore) return;
  historyPending = true;
  const currentSession = session;
  const button = byId<HTMLButtonElement>('load-more');
  button.disabled = true;
  try {
    const page: HistoryPage = await call('history', {
      limit: 20,
      before: nextBefore,
    });
    for (const record of page.items) records.set(record.id, record);
    historyExpanded = true;
    nextBefore = page.nextBefore;
    renderHistory();
  } finally {
    if (currentSession === session) {
      historyPending = false;
      button.disabled = false;
    }
  }
}

async function refresh(resetHistory = false) {
  if (!token) return;
  if (refreshPending) {
    // The pending one may have read the lists before the change that asked for this one.
    refreshAgain = true;
    return;
  }
  refreshPending = true;
  refreshAgain = false;
  const currentSession = session;
  byId('active-jobs').setAttribute('aria-busy', 'true');
  byId<HTMLButtonElement>('refresh').disabled = true;
  try {
    const [running, queued, failed] = await Promise.all([
      call('list', { status: 'running', limit: 100 }),
      call('list', { status: 'queued', limit: 100 }),
      call('list', { status: 'failed', limit: 10 }),
    ]);
    renderActive(running.items, queued.items);
    activeJobs = running.items.length + queued.items.length > 0;
    lastRefresh = Date.now();
    renderFailed(failed.items);
    if (!historyPending && (!historyExpanded || resetHistory)) {
      historyPending = true;
      try {
        const latest = await call('history', { limit: 20 });
        records.clear();
        for (const record of latest.items) records.set(record.id, record);
        nextBefore = latest.nextBefore;
        historyExpanded = false;
      } finally {
        if (currentSession === session) historyPending = false;
      }
    }
    renderHistory();
    byId('last-refresh').textContent = 'Updated ' + new Date().toLocaleTimeString();
  } catch (error) {
    report(error);
  } finally {
    if (currentSession === session) {
      refreshPending = false;
      byId('active-jobs').setAttribute('aria-busy', 'false');
      byId<HTMLButtonElement>('refresh').disabled = false;
      if (refreshAgain) void refresh();
    }
  }
}

function sourceLink(uri: string): HTMLElement | null {
  try {
    const url = new URL(uri);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const link = node('a', 'Open original source ↗', 'source-link');
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  } catch {
    return null;
  }
}

function download(content: string, fileName: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = node('a');
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderResult(record: ProcessedMedia) {
  byId('result-title').textContent = shortSource(record);
  const source = byId('result-source');
  source.replaceChildren();
  const link = sourceLink(record.request.source.uri);
  if (link) source.append(link);
  const container = byId('result-content');
  container.replaceChildren();
  const fields = [
    ['Output', kindLabel(record.request.kind)],
    ['Requested method', record.request.provider],
    ['Producer', record.result.provider],
    ['Model', record.result.model ?? 'Not applicable'],
    ['Inspection', record.media?.inspection.basis ?? 'Unspecified'],
    ['Processed', dateLabel(record.completedAt)],
    ['Language', record.result.detectedLanguage ?? 'Unspecified'],
    ['Duration', record.media ? durationLabel(record.media.inspection.durationMs) : 'Unavailable'],
    ['Format', record.media?.source.mimeType ?? 'Unspecified'],
    [
      'Size',
      record.media?.sizeBytes === undefined
        ? 'Unavailable'
        : new Intl.NumberFormat().format(record.media.sizeBytes) + ' bytes',
    ],
    ['Media ID', record.mediaId],
  ];
  const receipt = record.result.provenance;
  if (record.request.kind !== 'transcription' && record.request.speech)
    fields.push(['Speech policy', record.request.speech]);
  if (receipt?.mode) fields.push(['Mode', receipt.mode]);
  if (record.cachedFrom) fields.push(['Reused from', record.cachedFrom]);
  else if (receipt?.reused !== undefined) fields.push(['Reused', receipt.reused ? 'Yes' : 'No']);
  const speech = receipt?.transcription;
  if (speech)
    fields.push([
      'Speech',
      speech.provider === 'youtube'
        ? `YouTube · ${speech.trackKind} · ${speech.language} · ${speech.format}`
        : speech.provider === 'codex'
          ? ['codex', speech.protocol, speech.model].filter(Boolean).join(' · ')
          : `${speech.provider} · ${speech.model}`,
    ]);
  if (receipt?.fallbackReason) fields.push(['Caption fallback', receipt.fallbackReason]);
  if (receipt?.visuals)
    fields.push([
      'Frames',
      `${receipt.visuals.count} · ${receipt.visuals.strategy} · ${receipt.visuals.version}`,
    ]);
  if (receipt?.frameIntervalMs) fields.push(['Frame interval', `${receipt.frameIntervalMs} ms`]);
  if (speech?.provider === 'youtube')
    fields.push(['Caption SHA-256', speech.sha256], ['Caption parser', speech.parserVersion]);
  if (receipt?.evidenceDigests?.length)
    fields.push(['Evidence SHA-256', receipt.evidenceDigests.join(' ')]);
  const info = node('dl', undefined, 'detail-grid');
  for (const [label, value] of fields) {
    const item = node('div');
    item.append(node('dt', label), node('dd', value));
    info.append(item);
  }
  const tools = node('div', undefined, 'result-tools');
  const copy = node('button', 'Copy output');
  copy.type = 'button';
  copy.addEventListener('click', () => {
    if (!navigator.clipboard) {
      notice('Copy is unavailable. Use Download text instead.', true);
      return;
    }
    void navigator.clipboard
      .writeText(record.result.text)
      .then(() => notice('Output copied.'))
      .catch(() => notice('Copy is unavailable. Use Download text instead.', true));
  });
  const text = node('button', 'Download text');
  text.type = 'button';
  text.addEventListener('click', () =>
    download(record.result.text, record.id + '.txt', 'text/plain;charset=utf-8'),
  );
  const json = node('button', 'Download JSON');
  json.type = 'button';
  json.addEventListener('click', () =>
    download(JSON.stringify(record, null, 2), record.id + '.json', 'application/json'),
  );
  tools.append(copy, text, json);
  container.append(
    info,
    tools,
    node('h3', 'Output'),
    node('pre', record.result.text, 'result-text'),
  );
  // An article has neither a translation nor time ranges; its text and transcript show as usual.
  const translated = record.result.kind === 'article' ? undefined : record.result.translatedText;
  if (translated) {
    container.append(node('h3', 'Translation'), node('pre', translated, 'result-text'));
  }
  const timing = [
    ...record.result.segments,
    ...(record.result.kind === 'article' ? [] : record.result.timeRanges),
  ];
  if (timing.length) {
    const details = node('details');
    details.append(node('summary', 'Timestamps · ' + timing.length));
    const table = node('table', undefined, 'details-table');
    table.setAttribute('aria-label', 'Output timestamps');
    for (const range of timing) {
      const row = node('tr');
      row.append(
        node('td', durationLabel(range.startMs) + ' – ' + durationLabel(range.endMs), 'no-wrap'),
        node('td', 'text' in range ? range.text : (range.label ?? '')),
      );
      table.append(row);
    }
    details.append(table);
    container.append(details);
  }
  const metadata = node('details');
  metadata.append(
    node('summary', 'Media details and identifiers'),
    node(
      'pre',
      JSON.stringify(
        {
          id: record.id,
          mediaId: record.mediaId,
          fingerprint: record.fingerprint,
          source: record.media?.source ?? record.request.source,
          inspection: record.media?.inspection ?? null,
          sizeBytes: record.media?.sizeBytes,
          createdAt: record.createdAt,
          completedAt: record.completedAt,
          prompt: record.request.prompt,
          provenance: record.result.provenance,
        },
        null,
        2,
      ),
      'mono',
    ),
  );
  container.append(metadata);
}

async function openResult(id: string) {
  const request = ++resultRequest;
  byId('result-title').textContent = 'Loading result';
  byId('result-source').replaceChildren();
  byId('result-content').replaceChildren(node('p', 'Retrieving the saved output…'));
  if (!dialog.open) dialog.showModal();
  try {
    const record = await call('result', { id });
    if (request === resultRequest) renderResult(record);
  } catch (error) {
    if (request === resultRequest && token) {
      byId('result-content').replaceChildren(
        node('p', 'Could not load this result. Close and try again.'),
      );
    }
    report(error);
  }
}

const eventLabels: Record<JobEvent['type'], string> = {
  created: 'Created',
  started: 'Attempt started',
  reclaimed: 'Restarted after a lost lease',
  stage: 'Stage',
  progress: 'Progress',
  retried: 'Retried',
  canceled: 'Canceled',
  completed: 'Completed',
  cached: 'Reused a saved result',
  failed: 'Failed',
};
const terminalEvents = new Set<JobEvent['type']>(['completed', 'cached', 'failed', 'canceled']);

function resetJobPage() {
  jobPending = false;
  jobActive = false;
  renderedJob = '';
  clearInterval(jobTicker);
  disarmCancel();
  byId('job-page').hidden = true;
  byId('job-body').hidden = true;
  byId('job-missing').hidden = true;
  byId('job-title').textContent = 'Loading job';
  byId('job-eyebrow').textContent = 'Job';
  byId('job-subtitle').replaceChildren();
  byId('job-refresh').textContent = 'Connecting';
  byId('job-fields').replaceChildren();
  byId('job-error').replaceChildren();
  byId('job-events').replaceChildren();
}

/** A suggested follow-up rendered as the `media` command that makes it. */
function stepCommand(step: NextStep): string {
  const keys = Object.keys(step.input);
  return keys.length === 1 && keys[0] === 'id'
    ? `media ${step.operation} ${String(step.input.id)}`
    : `media ${step.operation} --input '${JSON.stringify(step.input)}'`;
}

/** What a job from before timelines existed still tells: creation and its outcome. */
function recordedEvents(job: JobView): JobEvent[] {
  const events: JobEvent[] = [{ at: job.createdAt, attempt: 0, type: 'created', stage: 'queued' }];
  if (job.status === 'completed')
    events.push({
      at: job.updatedAt,
      attempt: job.attempt,
      type: job.cachedFrom ? 'cached' : 'completed',
      stage: 'completed',
    });
  else if (job.status === 'failed' && job.error)
    events.push({
      at: job.updatedAt,
      attempt: job.attempt,
      type: job.error.code === 'canceled' ? 'canceled' : 'failed',
      detail: job.error.code + ': ' + job.error.message,
    });
  return events;
}

function renderJobError(error: NonNullable<JobView['error']>) {
  const container = byId('job-error');
  container.replaceChildren();
  const head = node('div', undefined, 'error-head');
  head.append(
    node('span', error.code, 'badge failed'),
    node('span', error.retryable ? 'Retryable' : 'Not retryable', 'badge'),
  );
  container.append(head, node('p', error.message, 'failure-message'));
  const details = Object.entries(error.details ?? {});
  if (details.length) {
    const table = node('table', undefined, 'details-table');
    table.setAttribute('aria-label', 'Error details');
    for (const [key, value] of details) {
      const row = node('tr');
      row.append(node('th', key), node('td', String(value), 'mono'));
      table.append(row);
    }
    container.append(table);
  }
  if (error.nextSteps?.length) {
    const steps = node('ul', undefined, 'steps');
    for (const step of error.nextSteps) {
      const item = node('li');
      item.append(node('code', stepCommand(step), 'mono'), node('div', step.reason, 'muted'));
      steps.append(item);
    }
    container.append(steps);
  }
}

/**
 * Rows oldest first. A row that enters a stage shows the time until the next event that is not
 * chunk progress, counting up while the job is still in it; progress rows show the time since the
 * previous event.
 */
function renderTimeline(job: JobView, events: JobEvent[]) {
  const body = byId('job-events');
  body.replaceChildren();
  byId('job-events-note').hidden = events.length > 0;
  const rows = events.length ? events : recordedEvents(job);
  rows.forEach((event, index) => {
    const row = node('tr');
    const label =
      event.type === 'started' && event.attempt > 1
        ? 'Attempt ' + event.attempt + ' started'
        : eventLabels[event.type];
    const duration = node('td', undefined, 'no-wrap');
    if (event.type === 'progress') {
      if (index > 0)
        duration.textContent =
          '+' + spanLabel(Date.parse(event.at) - Date.parse(rows[index - 1]!.at));
    } else if (!terminalEvents.has(event.type)) {
      const ends = rows.slice(index + 1).find((next) => next.type !== 'progress');
      if (ends) duration.textContent = spanLabel(Date.parse(ends.at) - Date.parse(event.at));
      else if (jobActive) {
        duration.className = 'no-wrap elapsed';
        duration.dataset.since = event.at;
        duration.textContent = spanLabel(Date.now() - Date.parse(event.at));
        row.className = 'current';
      }
    }
    row.append(
      node('td', timeLabel(event.at), 'no-wrap'),
      node('td', label),
      node('td', event.stage ?? ''),
      node('td', String(event.attempt)),
      node('td', event.detail ?? '', 'mono'),
      duration,
    );
    body.append(row);
  });
}

function tickElapsed() {
  for (const cell of Array.from(byId('job-events').querySelectorAll<HTMLElement>('[data-since]')))
    cell.textContent = spanLabel(Date.now() - Date.parse(cell.dataset.since!));
}

function renderJob(job: JobView, events: JobEvent[]) {
  jobActive = job.status === 'queued' || job.status === 'running';
  clearInterval(jobTicker);
  if (jobActive) jobTicker = setInterval(tickElapsed, 1000);
  const signature = JSON.stringify([job, events]);
  if (signature === renderedJob) return;
  renderedJob = signature;
  byId('job-missing').hidden = true;
  byId('job-body').hidden = false;
  byId('job-eyebrow').textContent = kindLabel(job.request.kind) + ' job';
  byId('job-title').textContent = shortSource(job);
  const subtitle = byId('job-subtitle');
  subtitle.replaceChildren(node('span', job.status, 'badge ' + job.status));
  if (job.stage && job.stage !== job.status) subtitle.append(' ' + job.stage);
  const link = sourceLink(job.request.source.uri);
  if (link) subtitle.append(' · ', link);
  const fields: [string, string][] = [
    ['Status', job.status],
    ['Stage', job.stage ?? 'Unrecorded'],
    ['Output', kindLabel(job.request.kind)],
    ['Provider', job.request.provider + (job.request.model ? ' · ' + job.request.model : '')],
    ['Source', job.request.source.kind.replaceAll('_', ' ') + ' · ' + shortSource(job)],
    ['Created', timeLabel(job.createdAt)],
    ['Updated', timeLabel(job.updatedAt)],
    ['Attempt', String(job.attempt)],
    ['Chunks', job.totalChunks ? job.completedChunks + ' / ' + job.totalChunks : 'Not planned'],
    ['Job ID', job.id],
  ];
  if (job.cachedFrom) fields.push(['Reused from', job.cachedFrom]);
  const list = byId('job-fields');
  list.replaceChildren();
  for (const [label, value] of fields) {
    const item = node('div');
    item.append(node('dt', label), node('dd', value));
    list.append(item);
  }
  byId('job-result').hidden = job.status !== 'completed';
  byId('job-retry').hidden = job.status !== 'failed';
  byId('job-cancel').hidden = !jobActive;
  byId('job-error-section').hidden = !job.error;
  if (job.error) renderJobError(job.error);
  renderTimeline(job, events);
}

/** An unknown job; one whose record expired may still have a retained result. */
async function renderMissing(id: string | null) {
  jobActive = false;
  clearInterval(jobTicker);
  byId('job-body').hidden = true;
  byId('job-missing').hidden = false;
  byId('job-title').textContent = 'Job not found';
  byId('job-refresh').textContent = 'Checked ' + new Date().toLocaleTimeString();
  byId('job-missing-actions').hidden = true;
  if (!id) return;
  try {
    await call('result', { id });
    byId('job-missing-title').textContent = 'The job record expired.';
    byId('job-missing-text').textContent =
      'Job details are kept for 30 days after a job finishes; its result is still saved.';
    byId('job-missing-actions').hidden = false;
  } catch (error) {
    if (!(error instanceof RequestError && error.status === 404)) report(error);
  }
}

async function loadJob() {
  if (!token || jobPending || jobPageId === null) return;
  const currentSession = session;
  jobPending = true;
  try {
    if (!uuidPattern.test(jobPageId)) return await renderMissing(null);
    const [job, events] = await Promise.all([
      call('get', { id: jobPageId }),
      call('events', { id: jobPageId }),
    ]);
    if (currentSession !== session) return;
    renderJob(job, events.items);
    byId('job-refresh').textContent = 'Updated ' + new Date().toLocaleTimeString();
  } catch (error) {
    if (currentSession !== session) return;
    if (error instanceof RequestError && error.status === 404) await renderMissing(jobPageId);
    else report(error);
  } finally {
    if (currentSession === session) jobPending = false;
  }
}

function jobAction(button: HTMLButtonElement, run: () => Promise<unknown>, done: string) {
  button.disabled = true;
  void run()
    .then(async () => {
      notice(done);
      await loadJob();
    })
    .catch(report)
    .finally(() => {
      button.disabled = false;
    });
}

/**
 * Runs `action` on a second click within five seconds, for actions without an undo. Returns a
 * function that takes back a first click.
 */
function onSecondClick(id: string, prompt: string, action: (button: HTMLButtonElement) => void) {
  const button = byId<HTMLButtonElement>(id);
  const label = button.textContent;
  let armed: ReturnType<typeof setTimeout> | undefined;
  const disarm = () => {
    clearTimeout(armed);
    armed = undefined;
    button.textContent = label;
  };
  button.addEventListener('click', () => {
    if (armed) {
      disarm();
      action(button);
      return;
    }
    button.textContent = prompt;
    armed = setTimeout(disarm, 5000);
  });
  return disarm;
}
const disarmCancel = onSecondClick('job-cancel', 'Click again to cancel', (button) => {
  if (jobPageId) jobAction(button, () => call('cancel', { id: jobPageId }), 'Job canceled.');
});
const disarmClear = onSecondClick('clear-failed', 'Click again to clear all', (button) =>
  clearFailed(button),
);

function connect(value: string) {
  signOut();
  token = value;
  const currentSession = session;
  const button = byId('login-form').querySelector('button')!;
  button.disabled = true;
  void call('info', {})
    .then(async (info) => {
      if (currentSession !== session) return;
      rememberToken(value);
      byId('login').hidden = true;
      byId('sign-out').hidden = false;
      byId('server-version').textContent = 'v' + info.version;
      notice('');
      if (jobPageId !== null) {
        byId('job-page').hidden = false;
        await loadJob();
        if (currentSession === session && token)
          polling = setInterval(() => {
            if (!document.hidden && jobActive) void loadJob();
          }, ACTIVE_POLL_MS);
        return;
      }
      byId('workspace').hidden = false;
      void syncSettings();
      await refresh(true);
      if (currentSession === session && token) {
        polling = setInterval(() => {
          if (document.hidden || refreshPending) return;
          if (activeJobs || Date.now() - lastRefresh >= IDLE_POLL_MS) void refresh();
        }, ACTIVE_POLL_MS);
      }
    })
    .catch((error: unknown) => {
      if (currentSession === session) byId('login').hidden = false;
      report(error);
    })
    .finally(() => {
      button.disabled = false;
    });
}

byId('login-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const value = byId<HTMLInputElement>('owner-token').value.trim();
  if (value) connect(value);
});
byId('sign-out').addEventListener('click', () => {
  rememberToken(null);
  signOut();
});
reloadSettings.addEventListener('click', () => void syncSettings());
methodFields.addEventListener('change', updateSaveState);
byId('settings-form').addEventListener('submit', (event) => {
  event.preventDefault();
  updateSaveState();
  if (saveSettings.disabled) return;
  const defaults = Object.fromEntries(
    methodSelects().map((field) => [field.name, field.value]),
  ) as Defaults;
  void syncSettings(defaults);
});
byId('refresh').addEventListener('click', () => void refresh(true));
byId('load-more').addEventListener('click', () => void loadOlderHistory().catch(report));
byId('close-result').addEventListener('click', () => {
  resultRequest++;
  dialog.close();
});
dialog.addEventListener('cancel', () => {
  resultRequest++;
});
byId('job-result').addEventListener('click', () => {
  if (jobPageId) void openResult(jobPageId);
});
byId('job-missing-result').addEventListener('click', () => {
  if (jobPageId) void openResult(jobPageId);
});
byId('job-retry').addEventListener('click', () => {
  const button = byId<HTMLButtonElement>('job-retry');
  if (jobPageId) jobAction(button, () => call('retry', { id: jobPageId }), 'Job queued again.');
});
const saved = rememberedToken();
if (saved) {
  connect(saved);
  byId('login').hidden = true;
}
