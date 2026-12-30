import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { composerResponses, currentSession } from '../../../tests/helpers/linuxDoComposerFallback';
import { createAppQueryClient } from '@/platform/query/serverState';
import { RequestCanceledError, type Fetcher } from '@/platform/network/request';
import { htmlResponse, settingsResponse, withResponseUrl } from '../../../tests/helpers/linuxDoComposerResponses';
import { runForumSourceReadAttempt } from '@/sources/forumSourceReadAttempt';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { loadLinuxDoUploadRules } from './imageUpload';
import { fetchLinuxDoPollCapabilities } from './pollCapabilities';
import { loadLinuxDoTopicCreationContext } from './topicCreation';
import { expectCalledOnce, expectNoCalls } from '../../../tests/unit/checks';

vi.mock('expo-file-system', () => ({ File: class {} }));
beforeEach(() => reader.queryClient.clear());
afterEach(() => {
  setDiagnosticWriter(null);
  vi.useRealTimers();
});

const imageRules = { authorized_extensions: 'jpg|png', max_image_size_kb: 4096 };
const siteRules = { ...imageRules, poll_maximum_options: 10 };
const updatedRules = { ...imageRules, max_image_size_kb: 2048 };
const alternateRules = { ...imageRules, max_image_size_kb: 8192, poll_maximum_options: 99 };
const reader = {
  queryClient: createAppQueryClient(),
  userAgent: 'fixture',
  expectedIdentityKey: 'linuxdo:reader',
  sessionEpoch: 0
};
const session = currentSession({ username: 'reader' });

function readUploadRules(transport: Fetcher) {
  return runForumSourceReadAttempt(
    'linuxdo',
    transport,
    (fetcher) => loadLinuxDoUploadRules({ ...reader, fetcher }),
    () => true
  );
}

function readPollCapabilities(transport: Fetcher) {
  return runForumSourceReadAttempt(
    'linuxdo',
    transport,
    (fetcher) => fetchLinuxDoPollCapabilities({ ...reader, fetcher }),
    () => true
  );
}

function siteRuleFetcher(
  siteSettings: Record<string, unknown>,
  latest: () => Response | Promise<Response> = () => htmlResponse('<html></html>', 'https://linux.do/latest'),
  username = 'reader'
) {
  return vi.fn(async (url: string) => {
    if (url.endsWith('/session/current.json')) return currentSession({ username })();
    if (url.endsWith('/site.json'))
      return withResponseUrl(
        Response.json({ categories: [{ id: 4, name: '技术', permission: 1 }], site_settings: siteSettings }),
        url
      );
    if (url.endsWith('/latest')) return latest();
    throw new Error('Unexpected rule request: ' + url);
  });
}

it.each([true, [4], null, -1, 0, 'bad', {}, 1.1].map((max_image_size_kb) => ({ max_image_size_kb })))(
  'requires a usable image size for uploads but allows topic composition with defaults ($max_image_size_kb)',
  async ({ max_image_size_kb }) => {
    const fetcher = siteRuleFetcher({ ...imageRules, max_image_size_kb });
    await expect(readUploadRules(fetcher)).rejects.toThrow('图片上传规则');
    await expect(loadLinuxDoTopicCreationContext({ ...reader, fetcher })).resolves.toMatchObject({
      maxImageBytes: 4 * 1024 * 1024
    });
  }
);

it.each([{ value: undefined }, { value: '' }, { value: ' | . ' }, { value: 123 }, { value: ['jpg'] }])(
  'rejects incomplete upload rules when authorized_extensions is missing or invalid ($value)',
  async ({ value: authorized_extensions }) => {
    await expect(readUploadRules(siteRuleFetcher({ ...imageRules, authorized_extensions }))).rejects.toThrow(
      '图片上传规则'
    );
    await expect(readUploadRules(siteRuleFetcher(imageRules))).resolves.toMatchObject({
      allowedExtensions: ['jpg', 'png']
    });
  }
);

it('applies verified /latest overrides and caches them only for the same account and epoch', async () => {
  const { makeFetcher, siteCommit, sessionCommit, latestCommit } = composerResponses(siteRules, () =>
    settingsResponse({ authorized_extensions: 'jpg| .PNG |webp', max_image_size_kb: '3072' }, 'https://linux.do/latest')
  );
  const fetcher = makeFetcher(session);
  await expect(readUploadRules(fetcher)).resolves.toEqual({
    allowedExtensions: ['jpg', 'png', 'webp'],
    maxImageBytes: 3072 * 1024
  });
  expectCalledOnce({ siteCommit, sessionCommit, latestCommit });

  await expect(
    loadLinuxDoUploadRules({
      ...reader,
      expectedIdentityKey: 'linuxdo:other',
      fetcher: siteRuleFetcher(updatedRules, undefined, 'other')
    })
  ).resolves.toMatchObject({ maxImageBytes: 2048 * 1024 });
  await expect(
    loadLinuxDoUploadRules({
      ...reader,
      sessionEpoch: 1,
      fetcher: siteRuleFetcher(imageRules)
    })
  ).resolves.toMatchObject({ maxImageBytes: 4096 * 1024 });
});

it('keeps upload policy local to its reader even for the same account and epoch', async () => {
  await expect(readUploadRules(siteRuleFetcher(imageRules))).resolves.toMatchObject({ maxImageBytes: 4096 * 1024 });
  const other = createAppQueryClient();
  try {
    await expect(
      loadLinuxDoUploadRules({ ...reader, queryClient: other, fetcher: siteRuleFetcher(updatedRules) })
    ).resolves.toMatchObject({ maxImageBytes: 2048 * 1024 });
    await expect(readUploadRules(siteRuleFetcher(updatedRules))).resolves.toMatchObject({ maxImageBytes: 4096 * 1024 });
  } finally {
    other.clear();
  }
});

it('reuses upload rules for five minutes, then observes a changed site limit', async () => {
  vi.useFakeTimers();
  const fetcher = siteRuleFetcher(imageRules);
  await expect(readUploadRules(fetcher)).resolves.toMatchObject({ maxImageBytes: 4096 * 1024 });
  const updated = siteRuleFetcher(updatedRules);
  vi.advanceTimersByTime(5 * 60_000 - 1);
  await expect(readUploadRules(updated)).resolves.toMatchObject({ maxImageBytes: 4096 * 1024 });
  expect(updated).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  await expect(readUploadRules(updated)).resolves.toMatchObject({ maxImageBytes: 2048 * 1024 });
});

it('does not reuse a rule response canceled during the /latest read', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const deferred = Promise.withResolvers<Response>();
  const fetcher = siteRuleFetcher(imageRules, () => {
    started.resolve();
    return deferred.promise;
  });
  const pending = loadLinuxDoUploadRules({ ...reader, fetcher, signal: controller.signal });
  await started.promise;
  controller.abort();
  deferred.resolve(htmlResponse('<html></html>', 'https://linux.do/latest'));

  await expect(pending).rejects.toBeInstanceOf(RequestCanceledError);
  await expect(readUploadRules(siteRuleFetcher(alternateRules))).resolves.toMatchObject({ maxImageBytes: 8192 * 1024 });
});

it('rejects rules when the uploader loses permission during the read and lets the next attempt retry', async () => {
  let current = true;
  const assertCurrent = () => {
    if (!current) throw new RequestCanceledError();
  };
  const fetcher = siteRuleFetcher(imageRules, () => {
    current = false;
    return htmlResponse('<html></html>', 'https://linux.do/latest');
  });
  const options = { ...reader, fetcher, assertCurrent };
  await expect(loadLinuxDoUploadRules(options)).rejects.toBeInstanceOf(RequestCanceledError);
  await expect(readUploadRules(siteRuleFetcher(updatedRules))).resolves.toMatchObject({ maxImageBytes: 2048 * 1024 });
  await expect(loadLinuxDoUploadRules(options)).rejects.toBeInstanceOf(RequestCanceledError);
});

function invalidOrigins(path: string) {
  return [
    '',
    'not-a-valid-url',
    'https://evil.example' + path,
    'http://linux.do' + path,
    'https://evil@linux.do' + path
  ];
}

// The same three responses supply both features. Only polls can omit /latest.
it.each(invalidOrigins('/latest'))(
  'refuses upload rules from %j but still uses verified site poll limits',
  async (badUrl) => {
    const events = captureDiagnosticEvents();
    const { makeFetcher, siteCommit, sessionCommit, latestCommit } = composerResponses(siteRules, () =>
      settingsResponse(alternateRules, badUrl)
    );
    await expect(readUploadRules(makeFetcher(session))).rejects.toThrow('其他站点');
    expectNoCalls({ latestCommit, siteCommit, sessionCommit });
    expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);

    await expect(readPollCapabilities(makeFetcher(session))).resolves.toMatchObject({ maxOptions: 10 });
    expect(latestCommit).not.toHaveBeenCalled();
    expectCalledOnce({ siteCommit, sessionCommit });
    await expect(readUploadRules(siteRuleFetcher(updatedRules))).resolves.toMatchObject({ maxImageBytes: 2048 * 1024 });
  }
);

it.each(invalidOrigins('/site.json'))('rejects a site response from %j for uploads and polls', async (badUrl) => {
  const events = captureDiagnosticEvents();
  const { makeFetcher, siteCommit, sessionCommit, latestCommit } = composerResponses(
    alternateRules,
    () => htmlResponse('<html></html>', 'https://linux.do/latest'),
    badUrl
  );
  await expect(readUploadRules(makeFetcher(session))).rejects.toThrow('其他站点');
  await expect(readPollCapabilities(makeFetcher(session))).rejects.toThrow('其他站点');
  expectNoCalls({ siteCommit, sessionCommit, latestCommit });
  expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);
  await expect(readUploadRules(siteRuleFetcher(updatedRules))).resolves.toMatchObject({ maxImageBytes: 2048 * 1024 });
});

it.each([
  ...invalidOrigins('/session/current.json'),
  'https://linux.do/other.json',
  'https://linux.do/login',
  'https://linux.do/session/current.json/',
  'https://linux.do/session/../session/current.json'
])('rejects session data from %j before granting any upload or poll permission', async (badUrl) => {
  const events = captureDiagnosticEvents();
  const { makeFetcher, siteCommit, sessionCommit, latestCommit } = composerResponses(siteRules, () =>
    settingsResponse({ ...siteRules, poll_maximum_options: 12 }, 'https://linux.do/latest')
  );
  const invalid = currentSession({ username: 'reader', staff: true }, badUrl);
  await expect(readUploadRules(makeFetcher(invalid))).rejects.toThrow('其他页面');
  await expect(readPollCapabilities(makeFetcher(invalid))).rejects.toThrow('其他页面');
  expectNoCalls({ siteCommit, sessionCommit, latestCommit });
  expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);
  expect(events).toContainEqual(expect.objectContaining({ recoveryDecision: 'rejected', ordinal: 1 }));

  await expect(readUploadRules(makeFetcher(session))).resolves.toEqual({
    allowedExtensions: ['jpg', 'png'],
    maxImageBytes: 4096 * 1024
  });
  expectCalledOnce({ siteCommit, sessionCommit, latestCommit });
});

it('discards all upload evidence on an account mismatch and refetches for the correct user', async () => {
  const events = captureDiagnosticEvents();
  const { makeFetcher, siteCommit, sessionCommit, latestCommit } = composerResponses(siteRules, () =>
    settingsResponse(imageRules, 'https://linux.do/latest')
  );
  await expect(readUploadRules(makeFetcher(currentSession({ username: 'other-user' })))).rejects.toMatchObject({
    source: 'linuxdo',
    reason: 'account-recheck-required',
    loginRequired: true
  });
  expectNoCalls({ siteCommit, sessionCommit, latestCommit });
  expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);
  await expect(readUploadRules(makeFetcher(session))).resolves.toMatchObject({ allowedExtensions: ['jpg', 'png'] });
  expectCalledOnce({ siteCommit, sessionCommit, latestCommit });
});
