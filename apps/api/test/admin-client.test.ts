// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  JobEvent,
  JobView,
  ProcessedMedia,
  ProcessedMediaSummary,
} from '@media-ingest/contracts';
import { adminPage } from '../src/admin-page.js';

const id = '11111111-1111-4111-8111-111111111111';
const olderId = '22222222-2222-4222-8222-222222222222';
const token = 'browser-test-owner-token';
let record: ProcessedMedia;
let jobs: JobView[];
let history: ProcessedMediaSummary[];
let older: ProcessedMediaSummary[];
let nextBefore: string | null;
let infoStatus: number;
let retryStatus: number;
const fetcher = vi.fn();
const defaults = { transcription: 'local', understanding: 'codex', article: 'claude-code' };
const methods = [
  { kind: 'transcription', provider: 'local', billing: 'local', configured: true },
  { kind: 'transcription', provider: 'openai', billing: 'metered', configured: false },
  { kind: 'understanding', provider: 'codex', billing: 'subscription', configured: true },
  { kind: 'understanding', provider: 'google-gemini', billing: 'metered', configured: true },
  { kind: 'article', provider: 'claude-code', billing: 'subscription', configured: true },
  { kind: 'transcription', provider: 'auto', billing: 'local', configured: true },
].map((method) => ({
  ...method,
  modes: method.provider === 'codex' ? ['overview', 'detailed'] : [],
  speech: method.billing === 'subscription' ? ['auto', 'local'] : [],
}));

function methodSelect(kind: string) {
  return document.querySelector<HTMLSelectElement>(`select[name="${kind}"]`)!;
}

function summary(value: ProcessedMedia): ProcessedMediaSummary {
  const { result, ...rest } = value;
  return { ...rest, provenance: result.provenance, preview: result.text.slice(0, 240) };
}
function element<T extends HTMLElement = HTMLElement>(name: string): T {
  return document.getElementById(name) as T;
}
function button(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find((item) => item.textContent === text);
  if (!found) throw new Error('Missing button ' + text);
  return found;
}
async function signIn() {
  element<HTMLInputElement>('owner-token').value = token;
  element('login-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(element('last-refresh').textContent).toContain('Updated'));
}
async function openResult() {
  button('Open').click();
  await vi.waitFor(() =>
    expect(element('result-content').textContent).toContain(record.result.text),
  );
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  document.body.innerHTML = adminPage().split('<body>')[1]!.split('<script type="module"')[0]!;
  infoStatus = 200;
  retryStatus = 200;
  nextBefore = null;
  record = {
    id,
    mediaId: 'native-video-id',
    fingerprint: 'content-hash',
    request: {
      kind: 'understanding',
      source: { kind: 'youtube', uri: 'https://youtube.com/watch?v=fixture' },
      provider: 'google-gemini',
      model: 'fixture-model',
      prompt: 'Describe the changes',
    },
    media: {
      source: {
        source: { kind: 'youtube', uri: 'https://youtube.com/watch?v=fixture' },
        fileName: 'Recording.mp4',
        metadata: { title: 'Product demonstration' },
      },
      inspection: { durationMs: 42_000, hasAudio: true, hasVideo: true },
    },
    createdAt: '2026-11-01T10:00:00.000Z',
    completedAt: '2026-11-01T10:01:00.000Z',
    result: {
      kind: 'understanding',
      provider: 'google-gemini',
      model: 'fixture-model',
      text: 'A person demonstrates the application.',
      translatedText: 'Une personne présente une application.',
      detectedLanguage: 'en',
      segments: [{ startMs: 0, endMs: 1000, text: 'First step' }],
      timeRanges: [{ startMs: 1000, endMs: 2000, label: 'Application opens' }],
    },
  };
  jobs = [
    {
      id,
      request: record.request,
      status: 'running',
      createdAt: record.createdAt,
      updatedAt: record.createdAt,
      completedChunks: 1,
      totalChunks: 3,
      attempt: 1,
      result: null,
      error: null,
    },
  ];
  history = [summary(record)];
  older = [summary({ ...record, id: olderId, completedAt: '2026-10-01T10:00:00.000Z' })];
  fetcher.mockReset().mockImplementation(async (path: string, init: RequestInit) => {
    expect(init.credentials).toBe('omit');
    expect(init.redirect).toBe('error');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer ' + token);
    const url = new URL(path, 'http://localhost');
    if (url.pathname === '/v1/methods') return Response.json({ defaults, methods });
    if (url.pathname === '/admin/settings')
      return Response.json({ defaults: JSON.parse(String(init.body)), methods });
    if (url.pathname === '/v1/info')
      return Response.json({ version: '1.1.0' }, { status: infoStatus });
    if (url.pathname === '/v1/jobs') {
      return Response.json({
        items: jobs.filter((job) => job.status === url.searchParams.get('status')),
      });
    }
    if (url.pathname === '/v1/history') {
      return Response.json({
        items: url.searchParams.get('before') ? older : history,
        nextBefore: url.searchParams.get('before') ? null : nextBefore,
      });
    }
    if (url.pathname.startsWith('/admin/failed-jobs')) {
      const target = url.pathname.split('/')[3];
      const kept = jobs.filter(
        (job) => job.status !== 'failed' || (target !== undefined && job.id !== target),
      );
      const cleared = jobs.length - kept.length;
      jobs = kept;
      return Response.json({ cleared });
    }
    if (url.pathname.endsWith('/retry')) return Response.json({}, { status: retryStatus });
    return Response.json(record);
  });
  vi.stubGlobal('fetch', fetcher);
  // Node's own localStorage global shadows happy-dom's, so each test gets a fresh browser store.
  vi.stubGlobal('localStorage', new Storage());
  await import('../src/admin-client.js');
});

async function reload() {
  vi.resetModules();
  document.body.innerHTML = adminPage().split('<body>')[1]!.split('<script type="module"')[0]!;
  await import('../src/admin-client.js');
}

afterEach(() => {
  element('sign-out')?.click();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('admin workspace', () => {
  it('allows changing one default while another remains unavailable', async () => {
    await signIn();
    methodSelect('article').options[0]!.disabled = true;
    const analysis = methodSelect('understanding');
    analysis.value = 'google-gemini';
    analysis.dispatchEvent(new Event('change', { bubbles: true }));
    button('Save defaults').click();
    await vi.waitFor(() => expect(element('settings-status').textContent).toContain('saved'));
  });
  it('labels billing, preserves selections during polling and saves only configured methods', async () => {
    await signIn();
    const transcript = methodSelect('transcription');
    const analysis = methodSelect('understanding');
    expect(transcript.value).toBe('local');
    expect(analysis.value).toBe('codex');
    expect(methodSelect('article').value).toBe('claude-code');
    expect(transcript.options[0]?.textContent).toContain('· local');
    expect(transcript.options[1]?.disabled).toBe(true);
    expect(transcript.options[1]?.textContent).toBe('[Metered API] openai · not configured');
    expect(analysis.options[0]?.textContent).toContain('subscription');
    expect(analysis.options[0]?.textContent).toContain(
      'modes: overview/detailed · speech: auto/local',
    );
    expect(transcript.options[2]?.textContent).toContain('YouTube captions then local');
    expect(analysis.options[1]?.textContent).toBe('[Metered API] google-gemini');
    transcript.value = 'openai';
    element('settings-form').dispatchEvent(new Event('submit', { cancelable: true }));
    expect(button('Save defaults').disabled).toBe(true);
    transcript.value = 'local';
    analysis.value = 'google-gemini';
    analysis.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(4000);
    expect(methodSelect('understanding')).toBe(analysis);
    expect(fetcher.mock.calls.some(([path]) => path === '/admin/settings')).toBe(false);
    button('Save defaults').click();
    expect(analysis.disabled).toBe(true);
    await vi.waitFor(() => expect(element('settings-status').textContent).toContain('saved'));
    expect(fetcher).toHaveBeenCalledWith(
      '/admin/settings',
      expect.objectContaining({
        method: 'PUT',
        headers: expect.objectContaining({
          'x-media-contract': expect.stringMatching(/^[a-f0-9]{64}$/),
        }),
        body: JSON.stringify({ ...defaults, understanding: 'google-gemini' }),
      }),
    );
    expect(methodSelect('understanding').value).toBe('google-gemini');
  });

  it('keeps edits on a failed save and reloads authoritative defaults', async () => {
    await signIn();
    methodSelect('understanding').value = 'google-gemini';
    fetcher.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    button('Save defaults').click();
    await vi.waitFor(() =>
      expect(element('settings-status').textContent).toContain('Could not save'),
    );
    expect(element('settings-status').textContent).toContain('permission');
    expect(methodSelect('understanding').value).toBe('google-gemini');
    expect(button('Save defaults').disabled).toBe(false);
    button('Reload defaults').click();
    await vi.waitFor(() => expect(methodSelect('understanding').value).toBe('codex'));
    expect(element('settings-status').textContent).toBe('');
  });

  it('discards an outstanding settings save across sign-out and reconnect', async () => {
    await signIn();
    let resolve!: (response: Response) => void;
    fetcher.mockImplementationOnce(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    button('Save defaults').click();
    element('sign-out').click();
    expect(element('methods').children).toHaveLength(0);
    expect(element('settings-status').textContent).toBe('');
    await signIn();
    resolve(Response.json({ defaults: { ...defaults, understanding: 'google-gemini' }, methods }));
    await vi.advanceTimersByTimeAsync(0);
    expect(methodSelect('understanding').value).toBe('codex');
    expect(button('Save defaults').disabled).toBe(false);
    fetcher.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    button('Save defaults').click();
    await vi.waitFor(() => expect(element('workspace').hidden).toBe(true));
    expect(element('methods').children).toHaveLength(0);
  });

  it('waits for login and displays active work and history', async () => {
    expect(fetcher).not.toHaveBeenCalled();
    expect(element('workspace').hidden).toBe(true);
    await signIn();
    expect(element<HTMLInputElement>('owner-token').value).toBe('');
    expect(element('login').hidden).toBe(true);
    expect(element('running-count').textContent).toBe('1');
    expect(element('active-jobs').textContent).toContain('1 / 3 chunks');
    expect(element('history-rows').textContent).toContain('Product demonstration');
    expect(element('server-version').textContent).toBe('v1.1.0');
    expect(document.querySelector('progress')?.getAttribute('aria-label')).toContain(
      'Processing progress',
    );
    element('sign-out').click();
    expect(element('workspace').hidden).toBe(true);
    expect(element('history-rows').textContent).toBe('');
  });

  it('renders completed results, translation, timestamps and metadata without job details', async () => {
    jobs = [];
    await signIn();
    expect(element('active-jobs').textContent).toContain('The queue is clear');
    await openResult();
    expect(element<HTMLDialogElement>('result-dialog').open).toBe(true);
    expect(element('result-content').textContent).toContain('Une personne');
    expect(element('result-content').textContent).toContain('Application opens');
    expect(element('result-content').textContent).toContain('native-video-id');
    expect(element('result-content').textContent).toContain('0:42');
    expect(element('result-source').querySelector('a')?.rel).toContain('noreferrer');
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    button('Copy output').click();
    await vi.waitFor(() => expect(copy).toHaveBeenCalledWith(record.result.text));
    const save = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fixture');
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    button('Download text').click();
    button('Download JSON').click();
    expect(save).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    element('close-result').click();
    expect(element<HTMLDialogElement>('result-dialog').open).toBe(false);
  });

  it('distinguishes caption production from the requested policy and displays receipt hashes', async () => {
    record.request = { kind: 'transcription', provider: 'auto', source: record.request.source };
    record.result = {
      kind: 'transcription',
      provider: 'youtube',
      model: null,
      text: 'Caption words',
      segments: [],
      timeRanges: [],
      detectedLanguage: 'en',
      provenance: {
        reused: true,
        evidenceDigests: ['ab'.repeat(32)],
        transcription: {
          provider: 'youtube',
          trackKind: 'manual',
          language: 'en',
          format: 'vtt',
          sha256: 'cd'.repeat(32),
          parserVersion: '1',
        },
      },
    };
    history = [summary(record)];
    await signIn();
    expect(element('history-rows').textContent).toContain('youtube · reused');
    await openResult();
    for (const text of [
      'auto',
      'Not applicable',
      'YouTube · manual · en · vtt',
      'ab'.repeat(32),
      'cd'.repeat(32),
    ])
      expect(element('result-content').textContent).toContain(text);
  });

  it('escapes source titles and output text and excludes unsafe source links', async () => {
    record.media!.source.metadata.title = '<img src=x onerror=alert(1)>';
    record.request.source.uri = 'javascript:alert(1)';
    record.result.text = '<script>alert("fixture")</script>';
    history = [summary(record)];
    await signIn();
    await openResult();
    expect(element('history-rows').querySelector('img')).toBeNull();
    expect(element('result-content').querySelector('script')).toBeNull();
    expect(element('result-content').textContent).toContain(record.result.text);
    expect(element('result-source').querySelector('a')).toBeNull();
  });

  it('loads older result pages, preserves them during polling and refreshes the first page explicitly', async () => {
    nextBefore = id;
    await signIn();
    element('load-more').click();
    await vi.waitFor(() => expect(element('history-rows').children).toHaveLength(2));
    expect(fetcher.mock.calls.some(([path]) => String(path).includes('before=' + id))).toBe(true);
    jobs = [];
    await vi.advanceTimersByTimeAsync(4000);
    expect(element('running-count').textContent).toBe('0');
    expect(element('history-rows').children).toHaveLength(2);
    element('refresh').click();
    await vi.waitFor(() => expect(element('history-rows').children).toHaveLength(1));
  });

  it('polls every 4 s while jobs are active, every 30 s when idle and never while hidden', async () => {
    const listCalls = () =>
      fetcher.mock.calls.filter(([path]) => String(path).startsWith('/v1/jobs')).length;
    await signIn();
    const afterLogin = listCalls();
    await vi.advanceTimersByTimeAsync(4000);
    expect(listCalls()).toBe(afterLogin + 3);
    jobs = [];
    await vi.advanceTimersByTimeAsync(4000);
    expect(listCalls()).toBe(afterLogin + 6);
    // The first 4 s tick at least 30 s after the last refresh polls again.
    await vi.advanceTimersByTimeAsync(28_000);
    expect(listCalls()).toBe(afterLogin + 6);
    await vi.advanceTimersByTimeAsync(4000);
    expect(listCalls()).toBe(afterLogin + 9);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(listCalls()).toBe(afterLogin + 9);
    hidden.mockRestore();
  });

  it('preserves keyboard focus on unchanged actions during polling and renders again after login', async () => {
    jobs[0]!.status = 'failed';
    await signIn();
    const retry = button('Retry job');
    retry.focus();
    await vi.advanceTimersByTimeAsync(4000);
    expect(document.activeElement).toBe(retry);
    const open = button('Open');
    open.focus();
    await vi.advanceTimersByTimeAsync(4000);
    expect(document.activeElement).toBe(open);
    element('sign-out').click();
    await signIn();
    expect(element('history-rows').children).toHaveLength(1);
    expect(element('failed-jobs').children).toHaveLength(1);
  });

  it('retries failed jobs only after a click and sends the current contract fingerprint', async () => {
    jobs[0]!.status = 'failed';
    jobs[0]!.error = { code: 'fixture', message: 'Source unavailable', retryable: true };
    await signIn();
    expect(element('failures').hidden).toBe(false);
    expect(element('failed-jobs').textContent).toContain('Source unavailable');
    expect(fetcher.mock.calls.some(([path]) => String(path).endsWith('/retry'))).toBe(false);
    button('Retry job').click();
    await vi.waitFor(() => expect(element('notice').textContent).toContain('queued'));
    const retry = fetcher.mock.calls.find(([path]) => String(path).endsWith('/retry'))!;
    expect(retry[1]).toMatchObject({ method: 'POST', body: '{}' });
    expect((retry[1].headers as Record<string, string>)['x-media-contract']).toMatch(
      /^[a-f0-9]{64}$/,
    );
  });

  function failJobs(...ids: string[]) {
    jobs = ids.map((jobId) => ({
      ...jobs[0]!,
      id: jobId,
      status: 'failed',
      error: { code: 'fixture', message: 'Source unavailable', retryable: true },
    }));
  }
  const clearCalls = () =>
    fetcher.mock.calls.filter(([, init]) => init.method === 'DELETE').map(([path]) => path);

  it('clears one failed job and keeps the others', async () => {
    failJobs(id, olderId);
    await signIn();
    expect(element('failed-jobs').children).toHaveLength(2);
    button('Clear').click();
    await vi.waitFor(() => expect(element('failed-jobs').children).toHaveLength(1));
    expect(clearCalls()).toEqual([`/admin/failed-jobs/${id}`]);
    expect(element('notice').textContent).toBe('Cleared 1 failed job.');
    expect(element('failed-jobs').querySelector('a')!.getAttribute('href')).toContain(olderId);
  });

  it('clears all failed jobs on a second click within five seconds', async () => {
    failJobs(id, olderId);
    await signIn();
    const clear = element('clear-failed');
    clear.click();
    expect(clear.textContent).toBe('Click again to clear all');
    await vi.advanceTimersByTimeAsync(5000);
    expect(clear.textContent).toBe('Clear all');
    clear.click();
    element('sign-out').click();
    expect(clear.textContent).toBe('Clear all');
    await signIn();
    clear.click();
    expect(clearCalls()).toEqual([]);
    clear.click();
    await vi.waitFor(() => expect(element('failures').hidden).toBe(true));
    expect(clearCalls()).toEqual(['/admin/failed-jobs']);
    expect(element('notice').textContent).toBe('Cleared 2 failed jobs.');
    expect(element('failed-count').textContent).toBe('0');
  });

  it('refreshes again when a job is cleared while an older refresh is still loading', async () => {
    failJobs(id);
    await signIn();
    const respond = fetcher.getMockImplementation()!;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    fetcher.mockImplementation(async (path: string, init: RequestInit) => {
      const response = await respond(path, init);
      if (path.includes('status=failed')) await held;
      return response;
    });
    element('refresh').click();
    await vi.advanceTimersByTimeAsync(0);
    button('Clear').click();
    await vi.waitFor(() => expect(element('notice').textContent).toContain('Cleared'));
    release();
    await vi.waitFor(() => expect(element('failures').hidden).toBe(true));
  });

  it.each([403, 404, 409, 503])('shows a bounded error for HTTP %s', async (status) => {
    infoStatus = status;
    element<HTMLInputElement>('owner-token').value = token;
    element('login-form').dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(element('notice').hidden).toBe(false));
    expect(element('notice').textContent).not.toContain(token);
    expect(element('workspace').hidden).toBe(true);
  });

  it('returns to login on 401 and prevents late responses from restoring private data after logout', async () => {
    await signIn();
    let resolve: ((value: Response) => void) | undefined;
    fetcher.mockImplementationOnce(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    button('Open').click();
    expect(resolve).toBeDefined();
    element('sign-out').click();
    resolve!(Response.json(record));
    await vi.waitFor(() => expect(element('login').hidden).toBe(false));
    expect(element('result-content').textContent).toBe('');
    expect(element<HTMLDialogElement>('result-dialog').open).toBe(false);
    infoStatus = 401;
    element<HTMLInputElement>('owner-token').value = token;
    element('login-form').dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(element('notice').textContent).toContain('not accepted'));
    expect(element('workspace').hidden).toBe(true);
  });

  it('remembers an accepted token across reloads and forgets it on sign-out', async () => {
    infoStatus = 401;
    element<HTMLInputElement>('owner-token').value = token;
    element('login-form').dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(element('notice').textContent).toContain('not accepted'));
    await reload();
    expect(element('login').hidden).toBe(false);
    infoStatus = 200;
    await signIn();
    fetcher.mockClear();
    await reload();
    expect(element('login').hidden).toBe(true);
    await vi.waitFor(() => expect(element('last-refresh').textContent).toContain('Updated'));
    expect(element('workspace').hidden).toBe(false);
    expect(fetcher).toHaveBeenCalled();
    element('sign-out').click();
    fetcher.mockClear();
    await reload();
    expect(element('login').hidden).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('forgets a remembered token the server rejects and shows login after a transport error', async () => {
    await signIn();
    fetcher.mockRejectedValueOnce(new TypeError('offline'));
    await reload();
    await vi.waitFor(() => expect(element('notice').textContent).toContain('Cannot reach'));
    expect(element('login').hidden).toBe(false);
    infoStatus = 401;
    await reload();
    await vi.waitFor(() => expect(element('notice').textContent).toContain('not accepted'));
    expect(element('login').hidden).toBe(false);
    fetcher.mockClear();
    await reload();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('shows empty history and sanitizes transport errors', async () => {
    jobs = [];
    history = [];
    await signIn();
    expect(element('history-empty').hidden).toBe(false);
    fetcher.mockRejectedValueOnce(new TypeError('private-upstream-body'));
    element('refresh').click();
    await vi.waitFor(() => expect(element('notice').textContent).toContain('Cannot reach'));
    expect(element('notice').textContent).not.toContain('private-upstream-body');
  });

  it('shows older uploaded results with missing metadata and recovers from a result lookup error', async () => {
    record.media = null;
    record.request = {
      kind: 'transcription',
      provider: 'openai',
      source: { kind: 'upload', uri: olderId },
    };
    record.result = {
      kind: 'transcription',
      provider: 'openai',
      model: 'fixture',
      text: 'Old saved words',
      segments: [],
      timeRanges: [],
      detectedLanguage: null,
    };
    history = [summary(record)];
    await signIn();
    expect(element('history-rows').textContent).toContain('Uploaded media');
    fetcher.mockResolvedValueOnce(Response.json({}, { status: 404 }));
    button('Open').click();
    await vi.waitFor(() => expect(element('notice').textContent).toContain('no longer available'));
    element('close-result').click();
    await openResult();
    expect(element('result-content').textContent).toContain('Unavailable');
    expect(element('result-content').textContent).toContain('Unspecified');
    expect(element('result-source').querySelector('a')).toBeNull();
  });
});

describe('job page', () => {
  const missing = '33333333-3333-4333-8333-333333333333';
  let job: JobView;
  let events: JobEvent[];
  let canceled: boolean;

  async function openJobPage(jobId: string) {
    window.history.replaceState(null, '', '/admin/jobs/' + jobId);
    localStorage.setItem('media-ingest.owner-token', token);
    await reload();
  }

  beforeEach(() => {
    vi.setSystemTime(Date.parse('2026-11-01T10:05:00.000Z'));
    canceled = false;
    job = { ...jobs[0]!, stage: 'framing', updatedAt: '2026-11-01T10:03:00.000Z' };
    events = [
      { at: '2026-11-01T10:00:00.000Z', attempt: 0, type: 'created', stage: 'queued' },
      { at: '2026-11-01T10:00:05.000Z', attempt: 1, type: 'started', stage: 'resolving' },
      { at: '2026-11-01T10:00:20.000Z', attempt: 1, type: 'stage', stage: 'transcribing' },
      {
        at: '2026-11-01T10:01:20.000Z',
        attempt: 1,
        type: 'progress',
        stage: 'transcribing',
        detail: '2/4 speech chunks',
      },
      { at: '2026-11-01T10:02:00.000Z', attempt: 1, type: 'stage', stage: 'framing' },
    ];
    const base = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (path: string, init: RequestInit) => {
      const url = new URL(path, 'http://localhost');
      if (url.pathname === `/v1/jobs/${id}`) return Response.json(job);
      if (url.pathname === `/v1/jobs/${id}/events`) return Response.json({ items: events });
      if (url.pathname === `/v1/jobs/${id}/cancel`) {
        canceled = true;
        job = {
          ...job,
          status: 'failed',
          stage: 'failed',
          error: { code: 'canceled', message: 'Canceled by the client', retryable: false },
        };
        return Response.json(job);
      }
      if (
        url.pathname.startsWith(`/v1/jobs/${missing}`) ||
        url.pathname === `/v1/history/${missing}`
      )
        return Response.json({ error: { code: 'not_found' } }, { status: 404 });
      if (url.pathname.startsWith(`/v1/jobs/${olderId}`))
        return Response.json({ error: { code: 'not_found' } }, { status: 404 });
      return base(path, init);
    });
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('opens the job from its URL after a remembered sign-in, with stage times that count up', async () => {
    await openJobPage(id);
    await vi.waitFor(() => expect(element('job-body').hidden).toBe(false));
    expect(element('workspace').hidden).toBe(true);
    expect(element('job-title').textContent).toBe('https://youtube.com/watch?v=fixture');
    expect(element('job-fields').textContent).toContain('1 / 3');
    const rows = [...element('job-events').querySelectorAll('tr')].map((row) =>
      [...row.querySelectorAll('td')].map((cell) => cell.textContent),
    );
    expect(rows.map((cells) => [cells[1], cells[2], cells[5]])).toEqual([
      ['Created', 'queued', '5 s'],
      ['Attempt started', 'resolving', '15 s'],
      ['Stage', 'transcribing', '1 min 40 s'],
      ['Progress', 'transcribing', '+1 min 00 s'],
      ['Stage', 'framing', '3 min 00 s'],
    ]);
    expect(rows[3]![4]).toBe('2/4 speech chunks');
    vi.advanceTimersByTime(2000);
    expect(element('job-events').querySelector('.elapsed')?.textContent).toBe('3 min 02 s');
    expect(element('job-retry').hidden).toBe(true);
    expect(element('job-result').hidden).toBe(true);
    // Cancel needs a second click and then shows the canceled job without polling it further.
    element('job-cancel').click();
    expect(canceled).toBe(false);
    element('job-cancel').click();
    await vi.waitFor(() => expect(element('job-error-section').hidden).toBe(false));
    expect(canceled).toBe(true);
    expect(element('job-error').textContent).toContain('canceled');
    expect(element('job-error').textContent).toContain('Not retryable');
    expect(element('job-retry').hidden).toBe(false);
    expect(element('job-events').querySelector('.elapsed')).toBeNull();
  });

  it('shows errors with details and next steps, and a job without a stored timeline', async () => {
    events = [];
    job = {
      ...job,
      status: 'failed',
      stage: 'failed',
      error: {
        code: 'processing_failed',
        message: 'Media processing failed: ffmpeg exited with code 1',
        retryable: false,
        details: { stage: 'framing', tool: 'ffmpeg', exitCode: 1, stderr: 'Invalid argument' },
        nextSteps: [
          { operation: 'resolve', input: { source: job.request.source }, reason: 'Check' },
        ],
      },
    };
    await openJobPage(id);
    await vi.waitFor(() => expect(element('job-body').hidden).toBe(false));
    const error = element('job-error').textContent;
    for (const text of ['processing_failed', 'ffmpeg exited', 'exitCode', 'Invalid argument'])
      expect(error).toContain(text);
    expect(error).toContain('media resolve --input');
    expect(element('job-events-note').hidden).toBe(false);
    expect(element('job-events').textContent).toContain('processing_failed: Media processing');
    fetcher.mockClear();
    vi.advanceTimersByTime(10_000);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('says when a job is unknown and offers the result of an expired one', async () => {
    await openJobPage(missing);
    await vi.waitFor(() => expect(element('job-missing').hidden).toBe(false));
    expect(element('job-missing').textContent).toContain('Job not found');
    expect(element('job-missing-actions').hidden).toBe(true);
    await openJobPage(olderId);
    await vi.waitFor(() => expect(element('job-missing').textContent).toContain('record expired'));
    expect(element('job-missing-actions').hidden).toBe(false);
    await openJobPage('not-a-job');
    await vi.waitFor(() => expect(element('job-missing').hidden).toBe(false));
    expect(element('job-refresh').textContent).toMatch(/^Checked /);
  });

  it('treats a malformed escape in the job URL as an unknown job', async () => {
    for (const segment of ['%ZZ', '%E0%A4%A']) {
      fetcher.mockClear();
      await openJobPage(segment);
      await vi.waitFor(() => expect(element('job-missing').hidden).toBe(false));
      expect(element('job-title').textContent).toBe('Job not found');
      expect(element('job-refresh').textContent).toMatch(/^Checked /);
      expect(element('job-missing-actions').hidden).toBe(true);
      // Not a job ID, so no job request is made for it.
      const paths = fetcher.mock.calls.map(
        ([path]) => new URL(path as string, 'http://l').pathname,
      );
      expect(
        paths.filter((path) => path.startsWith('/v1/jobs/') || path.startsWith('/v1/history/')),
      ).toEqual([]);
    }
  });

  it('disarms cancel on sign-out, so the first click after signing in again only arms it', async () => {
    await openJobPage(id);
    await vi.waitFor(() => expect(element('job-cancel').hidden).toBe(false));
    element('job-cancel').click();
    expect(element('job-cancel').textContent).toBe('Click again to cancel');
    element('sign-out').click();
    expect(element('job-cancel').textContent).toBe('Cancel job');
    element<HTMLInputElement>('owner-token').value = token;
    element('login-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(element('job-body').hidden).toBe(false));
    element('job-cancel').click();
    expect(element('job-cancel').textContent).toBe('Click again to cancel');
    await vi.advanceTimersByTimeAsync(0);
    expect(canceled).toBe(false);
  });

  it('links jobs in every overview list to their page', async () => {
    jobs.push({
      ...jobs[0]!,
      id: olderId,
      status: 'failed',
      error: { code: 'x', message: 'x', retryable: true },
    });
    await signIn();
    const links = (container: string) =>
      [...element(container).querySelectorAll('a')].map((link) => link.getAttribute('href'));
    expect(links('active-jobs')).toEqual([`/admin/jobs/${id}`]);
    expect(links('failed-jobs')).toEqual([`/admin/jobs/${olderId}`]);
    expect(links('history-rows')).toContain(`/admin/jobs/${id}`);
  });
});
