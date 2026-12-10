import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { RequestCanceledError } from '@/platform/network/request';
import { registerForumReadResponseEvidence, runForumSourceReadAttempt } from '@/sources/forumSourceReadAttempt';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { loadLinuxDoUploadRules } from './imageUpload';
import { fetchLinuxDoPollCapabilities } from './pollCapabilities';
import { loadLinuxDoTopicCreationContext } from './topicCreation';

vi.mock('expo-file-system', () => ({ File: class {} }));
beforeEach(() => appQueryClient.clear());
afterEach(() => {
  setDiagnosticWriter(null);
  vi.useRealTimers();
});

function htmlResponse(html: string, url?: string) {
  const response = new Response(html, { headers: { 'content-type': 'text/html' } });
  if (url !== undefined) Object.defineProperty(response, 'url', { value: url, configurable: true });
  return response;
}

function jsonResponseWithUrl(value: unknown, url?: string) {
  const response = Response.json(value);
  if (url !== undefined) Object.defineProperty(response, 'url', { value: url, configurable: true });
  return response;
}

function preloadedSettingsHtml(siteSettings: Record<string, unknown>) {
  return `<html><head><script id="data-preloaded" type="application/json">${JSON.stringify({
    siteSettings: JSON.stringify(siteSettings)
  })}</script></head></html>`;
}

it.each([true, [], null, -1, 0, 'bad', {}, 4096, '4096'])(
  'reads upload sizes from real composer rules (%j)',
  async (value) => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/session/current.json'))
        return jsonResponseWithUrl({ current_user: { username: 'reader' } }, url);
      if (url.endsWith('/site.json'))
        return jsonResponseWithUrl(
          {
            categories: [{ id: 4, name: '技术', permission: 1 }],
            site_settings: { authorized_extensions: 'jpg|.PNG', max_image_size_kb: value }
          },
          url
        );
      return htmlResponse('<html></html>', url);
    });
    const options = { fetcher, userAgent: 'fixture', expectedIdentityKey: 'linuxdo:reader', sessionEpoch: 0 };
    const result = loadLinuxDoUploadRules(options);
    if (value !== 4096 && value !== '4096') {
      await expect(result).rejects.toThrow('图片上传规则');
      await expect(loadLinuxDoTopicCreationContext(options)).resolves.toMatchObject({ maxImageBytes: 4 * 1024 * 1024 });
      return;
    }
    await expect(result).resolves.toEqual({ allowedExtensions: ['jpg', 'png'], maxImageBytes: 4 * 1024 * 1024 });
    await loadLinuxDoUploadRules(options);
    expect(fetcher).toHaveBeenCalledTimes(3);
    await loadLinuxDoUploadRules({ ...options, sessionEpoch: 1 });
    expect(fetcher).toHaveBeenCalledTimes(6);
  }
);

it('loads upload rules from same-origin /latest preloaded settings and accepts fallback evidence after identity verification', async () => {
  const latestCommit = vi.fn(async () => undefined);
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/session/current.json'))
      return jsonResponseWithUrl({ current_user: { username: 'reader' } }, url);
    if (url.endsWith('/site.json'))
      return jsonResponseWithUrl({ categories: [{ id: 4, name: '技术', permission: 1 }] }, url);
    const response = htmlResponse(
      preloadedSettingsHtml({ authorized_extensions: 'jpg| .PNG |webp', max_image_size_kb: '4096' }),
      'https://linux.do/latest'
    );
    registerForumReadResponseEvidence(init, response, {
      commit: latestCommit,
      kind: 'fallback',
      ordinal: 1,
      source: 'linuxdo'
    });
    return response;
  });

  const rules = await runForumSourceReadAttempt(
    'linuxdo',
    fetcher,
    (scopedFetcher) =>
      loadLinuxDoUploadRules({
        fetcher: scopedFetcher,
        userAgent: 'fixture',
        expectedIdentityKey: 'linuxdo:reader',
        sessionEpoch: 0
      }),
    () => true
  );
  expect(rules).toEqual({ allowedExtensions: ['jpg', 'png', 'webp'], maxImageBytes: 4 * 1024 * 1024 });
  expect(latestCommit).toHaveBeenCalledTimes(1);
});

it.each(['https://evil.example/latest', 'http://linux.do/latest', 'not-a-valid-url'])(
  'rejects cross-origin or invalid /latest response (%s) without overriding rules or accepting fallback evidence',
  async (foreignUrl) => {
    const events = captureDiagnosticEvents();
    const latestCommit = vi.fn(async () => undefined);
    const makeFetcher = () =>
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/session/current.json'))
          return jsonResponseWithUrl({ current_user: { username: 'reader' } }, url);
        if (url.endsWith('/site.json'))
          return jsonResponseWithUrl(
            {
              site_settings: {
                authorized_extensions: 'jpg|png',
                max_image_size_kb: 2048,
                poll_maximum_options: 10
              }
            },
            url
          );
        const response = htmlResponse(
          preloadedSettingsHtml({
            authorized_extensions: 'exe|html',
            max_image_size_kb: 999999,
            poll_maximum_options: 99
          }),
          foreignUrl
        );
        registerForumReadResponseEvidence(init, response, {
          commit: latestCommit,
          kind: 'fallback',
          ordinal: 1,
          source: 'linuxdo'
        });
        return response;
      });

    await expect(
      runForumSourceReadAttempt(
        'linuxdo',
        makeFetcher(),
        (scopedFetcher) =>
          loadLinuxDoUploadRules({
            fetcher: scopedFetcher,
            userAgent: 'fixture',
            expectedIdentityKey: 'linuxdo:reader',
            sessionEpoch: 0
          }),
        () => true
      )
    ).rejects.toThrow('其他站点');
    expect(latestCommit).not.toHaveBeenCalled();
    expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);

    const pollRules = await runForumSourceReadAttempt(
      'linuxdo',
      makeFetcher(),
      (scopedFetcher) =>
        fetchLinuxDoPollCapabilities({
          fetcher: scopedFetcher,
          userAgent: 'fixture',
          expectedIdentityKey: 'linuxdo:reader'
        }),
      () => true
    );
    expect(pollRules.maxOptions).toBe(10);
    expect(latestCommit).not.toHaveBeenCalled();
    expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);
  }
);

it('defers /latest fallback acceptance until expectedIdentityKey verification succeeds', async () => {
  const events = captureDiagnosticEvents();
  const latestCommit = vi.fn(async () => undefined);
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/session/current.json'))
      return jsonResponseWithUrl({ current_user: { username: 'other-user' } }, url);
    if (url.endsWith('/site.json')) return jsonResponseWithUrl({ site_settings: {} }, url);
    const response = htmlResponse(
      preloadedSettingsHtml({ authorized_extensions: 'jpg|png', max_image_size_kb: 4096 }),
      'https://linux.do/latest'
    );
    registerForumReadResponseEvidence(init, response, {
      commit: latestCommit,
      kind: 'fallback',
      ordinal: 1,
      source: 'linuxdo'
    });
    return response;
  });

  await expect(
    runForumSourceReadAttempt(
      'linuxdo',
      fetcher,
      (scopedFetcher) =>
        loadLinuxDoUploadRules({
          fetcher: scopedFetcher,
          userAgent: 'fixture',
          expectedIdentityKey: 'linuxdo:reader',
          sessionEpoch: 0
        }),
      () => true
    )
  ).rejects.toMatchObject({
    source: 'linuxdo',
    reason: 'account-recheck-required',
    loginRequired: true
  });
  expect(latestCommit).not.toHaveBeenCalled();
  expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);
  expect(appQueryClient.getQueryData(forumQueryKeys.linuxDoUploadRules('linuxdo:reader', 0))).toBeUndefined();
});

it('refetches upload rules after the 5-minute cache TTL expires', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-08T10:00:00Z'));
  const fetcher = vi.fn(async (url: string) => {
    if (url.endsWith('/session/current.json'))
      return jsonResponseWithUrl({ current_user: { username: 'reader' } }, url);
    if (url.endsWith('/site.json'))
      return jsonResponseWithUrl({ site_settings: { authorized_extensions: 'jpg|png', max_image_size_kb: 4096 } }, url);
    return htmlResponse('<html></html>', 'https://linux.do/latest');
  });
  const options = { fetcher, userAgent: 'fixture', expectedIdentityKey: 'linuxdo:reader', sessionEpoch: 0 };

  await expect(loadLinuxDoUploadRules(options)).resolves.toEqual({
    allowedExtensions: ['jpg', 'png'],
    maxImageBytes: 4 * 1024 * 1024
  });
  expect(fetcher).toHaveBeenCalledTimes(3);

  vi.advanceTimersByTime(5 * 60_000 - 1);
  await loadLinuxDoUploadRules(options);
  expect(fetcher).toHaveBeenCalledTimes(3);

  vi.advanceTimersByTime(1);
  await loadLinuxDoUploadRules(options);
  expect(fetcher).toHaveBeenCalledTimes(6);
});

it('cancels without caching when aborted mid-fetch before setQueryData', async () => {
  const controller = new AbortController();
  const deferred = Promise.withResolvers<Response>();
  const fetcher = vi.fn(async (url: string) => {
    if (url.endsWith('/session/current.json'))
      return jsonResponseWithUrl({ current_user: { username: 'reader' } }, url);
    if (url.endsWith('/site.json'))
      return jsonResponseWithUrl({ site_settings: { authorized_extensions: 'jpg|png', max_image_size_kb: 4096 } }, url);
    return deferred.promise;
  });

  const pending = loadLinuxDoUploadRules({
    fetcher,
    signal: controller.signal,
    userAgent: 'fixture',
    expectedIdentityKey: 'linuxdo:reader',
    sessionEpoch: 0
  });
  await Promise.resolve();
  controller.abort();
  deferred.resolve(htmlResponse('<html></html>', 'https://linux.do/latest'));

  await expect(pending).rejects.toBeInstanceOf(RequestCanceledError);
  expect(appQueryClient.getQueryData(forumQueryKeys.linuxDoUploadRules('linuxdo:reader', 0))).toBeUndefined();
});

it.each([{ value: undefined }, { value: '' }, { value: ' | . ' }, { value: 123 }, { value: ['jpg'] }])(
  'rejects incomplete upload rules when authorized_extensions is missing or invalid ($value)',
  async ({ value: authorizedExtensions }) => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/session/current.json'))
        return jsonResponseWithUrl({ current_user: { username: 'reader' } }, url);
      if (url.endsWith('/site.json'))
        return jsonResponseWithUrl(
          {
            site_settings: { authorized_extensions: authorizedExtensions, max_image_size_kb: 4096 }
          },
          url
        );
      return htmlResponse('<html></html>', 'https://linux.do/latest');
    });

    await expect(
      loadLinuxDoUploadRules({
        fetcher,
        userAgent: 'fixture',
        expectedIdentityKey: 'linuxdo:reader',
        sessionEpoch: 0
      })
    ).rejects.toThrow('图片上传规则');
    expect(appQueryClient.getQueryData(forumQueryKeys.linuxDoUploadRules('linuxdo:reader', 0))).toBeUndefined();
  }
);

it('rejects empty response.url on /latest instead of overriding same-origin /site.json rules (Scenario A)', async () => {
  const events = captureDiagnosticEvents();
  const siteCommit = vi.fn(async () => undefined);
  const sessionCommit = vi.fn(async () => undefined);
  const latestCommit = vi.fn(async () => undefined);
  const makeFetcher = () =>
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/session/current.json')) {
        const response = jsonResponseWithUrl(
          { current_user: { username: 'reader' } },
          'https://linux.do/session/current.json'
        );
        registerForumReadResponseEvidence(init, response, {
          commit: sessionCommit,
          kind: 'fallback',
          ordinal: 1,
          source: 'linuxdo'
        });
        return response;
      }
      if (url.endsWith('/site.json')) {
        const response = jsonResponseWithUrl(
          {
            site_settings: {
              authorized_extensions: 'jpg|png',
              max_image_size_kb: 4096,
              poll_maximum_options: 10
            }
          },
          'https://linux.do/site.json'
        );
        registerForumReadResponseEvidence(init, response, {
          commit: siteCommit,
          kind: 'fallback',
          ordinal: 2,
          source: 'linuxdo'
        });
        return response;
      }
      const response = htmlResponse(
        preloadedSettingsHtml({
          authorized_extensions: 'jpg|png',
          max_image_size_kb: 8192,
          poll_maximum_options: 99
        }),
        ''
      );
      registerForumReadResponseEvidence(init, response, {
        commit: latestCommit,
        kind: 'fallback',
        ordinal: 3,
        source: 'linuxdo'
      });
      return response;
    });

  await expect(
    runForumSourceReadAttempt(
      'linuxdo',
      makeFetcher(),
      (scopedFetcher) =>
        loadLinuxDoUploadRules({
          fetcher: scopedFetcher,
          userAgent: 'fixture',
          expectedIdentityKey: 'linuxdo:reader',
          sessionEpoch: 0
        }),
      () => true
    )
  ).rejects.toThrow('其他站点');
  expect(latestCommit).not.toHaveBeenCalled();
  expect(siteCommit).not.toHaveBeenCalled();
  expect(sessionCommit).not.toHaveBeenCalled();
  expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);
  expect(appQueryClient.getQueryData(forumQueryKeys.linuxDoUploadRules('linuxdo:reader', 0))).toBeUndefined();

  const pollRules = await runForumSourceReadAttempt(
    'linuxdo',
    makeFetcher(),
    (scopedFetcher) =>
      fetchLinuxDoPollCapabilities({
        fetcher: scopedFetcher,
        userAgent: 'fixture',
        expectedIdentityKey: 'linuxdo:reader'
      }),
    () => true
  );
  expect(pollRules.maxOptions).toBe(10);
  expect(latestCommit).not.toHaveBeenCalled();
  expect(siteCommit).toHaveBeenCalledTimes(1);
  expect(sessionCommit).toHaveBeenCalledTimes(1);
});

it.each([
  'https://evil.example/site.json',
  'http://linux.do/site.json',
  'https://evil@linux.do/site.json',
  'not-a-valid-url',
  ''
])(
  'rejects cross-origin, invalid, or empty /site.json response (%j) without adopting rules or accepting evidence (Scenario B)',
  async (badSiteUrl) => {
    const events = captureDiagnosticEvents();
    const siteCommit = vi.fn(async () => undefined);
    const sessionCommit = vi.fn(async () => undefined);
    const latestCommit = vi.fn(async () => undefined);
    const makeFetcher = () =>
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/session/current.json')) {
          const response = jsonResponseWithUrl(
            { current_user: { username: 'reader' } },
            'https://linux.do/session/current.json'
          );
          registerForumReadResponseEvidence(init, response, {
            commit: sessionCommit,
            kind: 'fallback',
            ordinal: 1,
            source: 'linuxdo'
          });
          return response;
        }
        if (url.endsWith('/site.json')) {
          const response = jsonResponseWithUrl(
            {
              site_settings: {
                authorized_extensions: 'jpg|png',
                max_image_size_kb: 8192,
                poll_maximum_options: 99
              }
            },
            badSiteUrl
          );
          registerForumReadResponseEvidence(init, response, {
            commit: siteCommit,
            kind: 'fallback',
            ordinal: 2,
            source: 'linuxdo'
          });
          return response;
        }
        const response = htmlResponse('<html></html>', 'https://linux.do/latest');
        registerForumReadResponseEvidence(init, response, {
          commit: latestCommit,
          kind: 'fallback',
          ordinal: 3,
          source: 'linuxdo'
        });
        return response;
      });

    await expect(
      runForumSourceReadAttempt(
        'linuxdo',
        makeFetcher(),
        (scopedFetcher) =>
          loadLinuxDoUploadRules({
            fetcher: scopedFetcher,
            userAgent: 'fixture',
            expectedIdentityKey: 'linuxdo:reader',
            sessionEpoch: 0
          }),
        () => true
      )
    ).rejects.toThrow('其他站点');
    expect(siteCommit).not.toHaveBeenCalled();
    expect(sessionCommit).not.toHaveBeenCalled();
    expect(latestCommit).not.toHaveBeenCalled();
    expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);
    expect(appQueryClient.getQueryData(forumQueryKeys.linuxDoUploadRules('linuxdo:reader', 0))).toBeUndefined();

    await expect(
      runForumSourceReadAttempt(
        'linuxdo',
        makeFetcher(),
        (scopedFetcher) =>
          fetchLinuxDoPollCapabilities({
            fetcher: scopedFetcher,
            userAgent: 'fixture',
            expectedIdentityKey: 'linuxdo:reader'
          }),
        () => true
      )
    ).rejects.toThrow('其他站点');
    expect(siteCommit).not.toHaveBeenCalled();
    expect(sessionCommit).not.toHaveBeenCalled();
    expect(latestCommit).not.toHaveBeenCalled();
    expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);
  }
);

it('defers /site.json, /session/current.json, and /latest fallback acceptance until identity verification succeeds', async () => {
  const events = captureDiagnosticEvents();
  const siteCommit = vi.fn(async () => undefined);
  const sessionCommit = vi.fn(async () => undefined);
  const latestCommit = vi.fn(async () => undefined);
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/session/current.json')) {
      const response = jsonResponseWithUrl(
        { current_user: { username: 'other-user' } },
        'https://linux.do/session/current.json'
      );
      registerForumReadResponseEvidence(init, response, {
        commit: sessionCommit,
        kind: 'fallback',
        ordinal: 1,
        source: 'linuxdo'
      });
      return response;
    }
    if (url.endsWith('/site.json')) {
      const response = jsonResponseWithUrl(
        { site_settings: { authorized_extensions: 'jpg|png', max_image_size_kb: 4096, poll_maximum_options: 10 } },
        'https://linux.do/site.json'
      );
      registerForumReadResponseEvidence(init, response, {
        commit: siteCommit,
        kind: 'fallback',
        ordinal: 2,
        source: 'linuxdo'
      });
      return response;
    }
    const response = htmlResponse(
      preloadedSettingsHtml({ authorized_extensions: 'jpg|png', max_image_size_kb: 4096 }),
      'https://linux.do/latest'
    );
    registerForumReadResponseEvidence(init, response, {
      commit: latestCommit,
      kind: 'fallback',
      ordinal: 3,
      source: 'linuxdo'
    });
    return response;
  });

  await expect(
    runForumSourceReadAttempt(
      'linuxdo',
      fetcher,
      (scopedFetcher) =>
        loadLinuxDoUploadRules({
          fetcher: scopedFetcher,
          userAgent: 'fixture',
          expectedIdentityKey: 'linuxdo:reader',
          sessionEpoch: 0
        }),
      () => true
    )
  ).rejects.toMatchObject({
    source: 'linuxdo',
    reason: 'account-recheck-required',
    loginRequired: true
  });
  expect(siteCommit).not.toHaveBeenCalled();
  expect(sessionCommit).not.toHaveBeenCalled();
  expect(latestCommit).not.toHaveBeenCalled();
  expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);
});

it.each([
  '',
  'https://linux.do/other.json',
  'https://linux.do/login',
  'https://evil.example/session/current.json',
  'http://linux.do/session/current.json',
  'https://evil@linux.do/session/current.json',
  'not-a-valid-url'
])(
  'rejects empty, wrong-path, invalid, or off-origin /session/current.json response (%j) for upload rules and poll capabilities while accepting verified same-origin control',
  async (badSessionUrl) => {
    const events = captureDiagnosticEvents();
    const siteCommit = vi.fn(async () => undefined);
    const sessionCommit = vi.fn(async () => undefined);
    const latestCommit = vi.fn(async () => undefined);
    const makeFetcher = (sessionUrl: string) =>
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/session/current.json')) {
          const response = jsonResponseWithUrl({ current_user: { username: 'reader', staff: true } }, sessionUrl);
          registerForumReadResponseEvidence(init, response, {
            commit: sessionCommit,
            kind: 'fallback',
            ordinal: 1,
            source: 'linuxdo'
          });
          return response;
        }
        if (url.endsWith('/site.json')) {
          const response = jsonResponseWithUrl(
            {
              site_settings: {
                authorized_extensions: 'jpg|png',
                max_image_size_kb: 4096,
                poll_maximum_options: 10
              }
            },
            'https://linux.do/site.json'
          );
          registerForumReadResponseEvidence(init, response, {
            commit: siteCommit,
            kind: 'fallback',
            ordinal: 2,
            source: 'linuxdo'
          });
          return response;
        }
        const response = htmlResponse(
          preloadedSettingsHtml({
            authorized_extensions: 'jpg|png',
            max_image_size_kb: 4096,
            poll_maximum_options: 12
          }),
          'https://linux.do/latest'
        );
        registerForumReadResponseEvidence(init, response, {
          commit: latestCommit,
          kind: 'fallback',
          ordinal: 3,
          source: 'linuxdo'
        });
        return response;
      });

    await expect(
      runForumSourceReadAttempt(
        'linuxdo',
        makeFetcher(badSessionUrl),
        (scopedFetcher) =>
          loadLinuxDoUploadRules({
            fetcher: scopedFetcher,
            userAgent: 'fixture',
            expectedIdentityKey: 'linuxdo:reader',
            sessionEpoch: 0
          }),
        () => true
      )
    ).rejects.toThrow('其他页面');
    await expect(
      runForumSourceReadAttempt(
        'linuxdo',
        makeFetcher(badSessionUrl),
        (scopedFetcher) =>
          fetchLinuxDoPollCapabilities({
            fetcher: scopedFetcher,
            userAgent: 'fixture',
            expectedIdentityKey: 'linuxdo:reader'
          }),
        () => true
      )
    ).rejects.toThrow('其他页面');
    expect(siteCommit).not.toHaveBeenCalled();
    expect(sessionCommit).not.toHaveBeenCalled();
    expect(latestCommit).not.toHaveBeenCalled();
    expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);
    expect(events.some((event) => event.recoveryDecision === 'rejected' && event.ordinal === 1)).toBe(true);
    expect(appQueryClient.getQueryData(forumQueryKeys.linuxDoUploadRules('linuxdo:reader', 0))).toBeUndefined();

    const uploadRules = await runForumSourceReadAttempt(
      'linuxdo',
      makeFetcher('https://linux.do/session/current.json'),
      (scopedFetcher) =>
        loadLinuxDoUploadRules({
          fetcher: scopedFetcher,
          userAgent: 'fixture',
          expectedIdentityKey: 'linuxdo:reader',
          sessionEpoch: 0
        }),
      () => true
    );
    expect(uploadRules).toEqual({ allowedExtensions: ['jpg', 'png'], maxImageBytes: 4 * 1024 * 1024 });
    expect(siteCommit).toHaveBeenCalledTimes(1);
    expect(sessionCommit).toHaveBeenCalledTimes(1);
    expect(latestCommit).toHaveBeenCalledTimes(1);

    const pollRules = await runForumSourceReadAttempt(
      'linuxdo',
      makeFetcher('https://linux.do/session/current.json'),
      (scopedFetcher) =>
        fetchLinuxDoPollCapabilities({
          fetcher: scopedFetcher,
          userAgent: 'fixture',
          expectedIdentityKey: 'linuxdo:reader'
        }),
      () => true
    );
    expect(pollRules.canUseStaffResults).toBe(true);
    expect(pollRules.maxOptions).toBe(12);
    expect(siteCommit).toHaveBeenCalledTimes(2);
    expect(sessionCommit).toHaveBeenCalledTimes(2);
    expect(latestCommit).toHaveBeenCalledTimes(2);
  }
);
