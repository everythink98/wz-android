import { jsonResponse } from '../../../tests/helpers/jsonResponse';
import { describe, expect, it, vi } from 'vitest';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { registerForumReadResponseEvidence, runForumSourceReadAttempt } from '@/sources/forumSourceReadAttempt';
import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import {
  fetchLinuxDoPollCapabilities,
  loadLinuxDoComposerRules,
  normalizeLinuxDoPollCapabilities
} from './pollCapabilities';

function withResponseUrl(response: Response, url: string) {
  Object.defineProperty(response, 'url', { value: url, configurable: true });
  return response;
}

function preloadedSettingsHtml(siteSettings: Record<string, unknown>) {
  return `<html><head><script id="data-preloaded" type="application/json">${JSON.stringify({
    siteSettings: JSON.stringify(siteSettings)
  })}</script></head></html>`;
}

describe('LinuxDo poll capabilities', () => {
  it.each([
    () => new Response('', { status: 404 }),
    () => Response.json({ current_user: null }),
    () => new Response('denied', { status: 403, headers: { 'Discourse-Logged-Out': '1' } })
  ])('requests account recheck only for a recognized current-session logout', async (session) => {
    const fetcher = async (url: string) =>
      url.endsWith('/session/current.json') ? session() : withResponseUrl(Response.json({}), url);
    await expect(fetchLinuxDoPollCapabilities({ fetcher, userAgent: 'test' })).rejects.toMatchObject({
      reason: 'account-recheck-required'
    });
  });

  it('preserves an ordinary current-session permission denial', async () => {
    const fetcher = async (url: string) =>
      url.endsWith('/session/current.json')
        ? Response.json({ error_type: 'permission_denied' }, { status: 403 })
        : withResponseUrl(Response.json({}), url);
    await expect(fetchLinuxDoPollCapabilities({ fetcher, userAgent: 'test' })).rejects.toMatchObject({
      reason: 'permission'
    });
  });

  it.each([401, 403])('cannot infer logout from HTTP %s alone', async (status) => {
    const fetcher = async (url: string) =>
      url.endsWith('/session/current.json') ? new Response('', { status }) : withResponseUrl(Response.json({}), url);
    let failure: unknown;
    try {
      await fetchLinuxDoPollCapabilities({ fetcher, userAgent: 'test' });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toHaveProperty('loginRequired', true);
  });
  it.each([null, '', ' '])('does not infer permission from an absent threshold or user level %j', (missing) => {
    const normalize = (level: unknown, threshold: unknown) =>
      normalizeLinuxDoPollCapabilities(
        { site_settings: { poll_enabled: true, poll_minimum_trust_level_to_create: threshold } },
        { current_user: { trust_level: level } }
      );
    expect(normalize(2, missing)).not.toHaveProperty('minTrust');
    expect(normalize(2, missing).canCreate).not.toBe(true);
    expect(normalize(missing, 0).canCreate).not.toBe(true);
    expect(normalize(0, 0).canCreate).toBeUndefined();
  });
  it.each([
    { trust_level: 0, can_create_poll: true },
    { trust_level: 2, can_create_poll: false }
  ])('uses the server poll permission for $can_create_poll regardless of trust level', (current_user) => {
    const site = { site_settings: { poll_enabled: true, poll_minimum_trust_level_to_create: 1 } };
    expect(normalizeLinuxDoPollCapabilities(site, { current_user }).canCreate).toBe(current_user.can_create_poll);
    expect(normalizeLinuxDoPollCapabilities({}, { current_user }).canCreate).toBe(current_user.can_create_poll);
    expect(
      normalizeLinuxDoPollCapabilities({ site_settings: { poll_enabled: false } }, { current_user }).canCreate
    ).toBe(false);
  });

  it('keeps bounded site groups, excludes everyone and reads the current staff permission', () => {
    expect(
      normalizeLinuxDoPollCapabilities(
        {
          groups: [
            { id: 0, name: 'everyone' },
            { id: 10, name: 'trust_level_1', display_name: '信任级别 1' },
            { id: 11, name: 'designers', display_name: '', full_name: '设计团队' },
            { id: 'bad', name: 'ignored' }
          ]
        },
        { current_user: { staff: true } }
      )
    ).toEqual({
      groups: [
        { id: 10, name: 'trust_level_1', displayName: '信任级别 1' },
        { id: 11, name: 'designers', displayName: '设计团队' }
      ],
      canUseStaffResults: true
    });
  });

  it('rejects read evidence for a failed same-origin site response', async () => {
    const events = captureDiagnosticEvents();
    const commit = vi.fn(async () => undefined);
    try {
      await expect(
        runForumSourceReadAttempt(
          'linuxdo',
          async (url, init) => {
            if (!url.endsWith('/site.json')) return withResponseUrl(jsonResponse({}), url);
            const response = withResponseUrl(Response.json({ errors: ['site unavailable'] }, { status: 503 }), url);
            registerForumReadResponseEvidence(init, response, {
              source: 'linuxdo',
              kind: 'fallback',
              ordinal: 1,
              commit
            });
            return response;
          },
          (fetcher) => fetchLinuxDoPollCapabilities({ fetcher, userAgent: 'ua' }),
          () => true
        )
      ).rejects.toMatchObject({ status: 503 });
      expect(events).toContainEqual(expect.objectContaining({ recoveryDecision: 'rejected', ordinal: 1 }));
      expect(commit).not.toHaveBeenCalled();
    } finally {
      setDiagnosticWriter(null);
    }
  });

  it('loads site and current-session facts through the existing LinuxDo action client', async () => {
    const fetcher = vi.fn(async (url: string) =>
      withResponseUrl(
        url.endsWith('/site.json')
          ? jsonResponse({ groups: [{ id: 10, name: 'trust_level_1', display_name: '信任级别 1' }] })
          : jsonResponse({ current_user: { staff: false } }),
        url
      )
    );

    await expect(fetchLinuxDoPollCapabilities({ fetcher, userAgent: 'ua' })).resolves.toEqual({
      groups: [{ id: 10, name: 'trust_level_1', displayName: '信任级别 1' }],
      canUseStaffResults: false
    });
    expect(fetcher.mock.calls.map(([url]) => url).sort()).toEqual([
      'https://linux.do/latest',
      'https://linux.do/session/current.json',
      'https://linux.do/site.json'
    ]);
  });

  it.each([
    { current: { groups: [{ id: 12, name: 'Fixture_Group' }] }, expected: ['fixture_group'] },
    { current: { groups: [] }, expected: [] },
    { current: { visible_groups: [{ name: 'fixture_group' }] }, expected: undefined },
    { current: { groups: [{ id: 12 }] }, expected: undefined }
  ])('reads member groups from the original current_user response ($current)', async ({ current, expected }) => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/session/current.json'))
        return withResponseUrl(jsonResponse({ current_user: { username: 'fixture', ...current } }), url);
      return withResponseUrl(jsonResponse({ groups: [{ id: 11, name: 'site-directory-only' }] }), url);
    });
    const rules = await fetchLinuxDoPollCapabilities({
      fetcher,
      userAgent: 'ua',
      expectedIdentityKey: 'linuxdo:fixture'
    });
    expect(rules.viewerGroups).toEqual(expected);
  });

  it('ignores empty response.url on /latest for poll capabilities and rejects it when settings are required', async () => {
    const siteCommit = vi.fn(async () => undefined);
    const latestCommit = vi.fn(async () => undefined);
    const makeFetcher = () =>
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/session/current.json'))
          return withResponseUrl(
            jsonResponse({ current_user: { username: 'reader' } }),
            'https://linux.do/session/current.json'
          );
        if (url.endsWith('/site.json')) {
          const response = withResponseUrl(
            jsonResponse({ site_settings: { max_image_size_kb: 4096, poll_maximum_options: 10 } }),
            'https://linux.do/site.json'
          );
          registerForumReadResponseEvidence(init, response, {
            commit: siteCommit,
            kind: 'fallback',
            ordinal: 1,
            source: 'linuxdo'
          });
          return response;
        }
        const response = withResponseUrl(
          new Response(preloadedSettingsHtml({ max_image_size_kb: 8192, poll_maximum_options: 99 }), {
            headers: { 'content-type': 'text/html' }
          }),
          ''
        );
        registerForumReadResponseEvidence(init, response, {
          commit: latestCommit,
          kind: 'fallback',
          ordinal: 2,
          source: 'linuxdo'
        });
        return response;
      });

    await expect(
      runForumSourceReadAttempt(
        'linuxdo',
        makeFetcher(),
        (scopedFetcher) =>
          loadLinuxDoComposerRules(
            { fetcher: scopedFetcher, userAgent: 'ua', expectedIdentityKey: 'linuxdo:reader' },
            true
          ),
        () => true
      )
    ).rejects.toThrow('其他站点');
    expect(siteCommit).not.toHaveBeenCalled();
    expect(latestCommit).not.toHaveBeenCalled();

    const capabilities = await runForumSourceReadAttempt(
      'linuxdo',
      makeFetcher(),
      (scopedFetcher) =>
        fetchLinuxDoPollCapabilities({
          fetcher: scopedFetcher,
          userAgent: 'ua',
          expectedIdentityKey: 'linuxdo:reader'
        }),
      () => true
    );
    expect(capabilities.maxOptions).toBe(10);
    expect(siteCommit).toHaveBeenCalledTimes(1);
    expect(latestCommit).not.toHaveBeenCalled();
  });

  it.each(['https://evil.example/site.json', 'http://linux.do/site.json', 'not-a-valid-url', ''])(
    'rejects cross-origin, invalid, or empty /site.json response (%j) for both composer rules and poll capabilities',
    async (badSiteUrl) => {
      const siteCommit = vi.fn(async () => undefined);
      const latestCommit = vi.fn(async () => undefined);
      const makeFetcher = () =>
        vi.fn(async (url: string, init?: RequestInit) => {
          if (url.endsWith('/session/current.json'))
            return withResponseUrl(
              jsonResponse({ current_user: { username: 'reader' } }),
              'https://linux.do/session/current.json'
            );
          if (url.endsWith('/site.json')) {
            const response = withResponseUrl(
              jsonResponse({ site_settings: { max_image_size_kb: 8192, poll_maximum_options: 99 } }),
              badSiteUrl
            );
            registerForumReadResponseEvidence(init, response, {
              commit: siteCommit,
              kind: 'fallback',
              ordinal: 1,
              source: 'linuxdo'
            });
            return response;
          }
          const response = withResponseUrl(new Response('<html></html>'), 'https://linux.do/latest');
          registerForumReadResponseEvidence(init, response, {
            commit: latestCommit,
            kind: 'fallback',
            ordinal: 2,
            source: 'linuxdo'
          });
          return response;
        });

      await expect(
        runForumSourceReadAttempt(
          'linuxdo',
          makeFetcher(),
          (scopedFetcher) =>
            loadLinuxDoComposerRules(
              { fetcher: scopedFetcher, userAgent: 'ua', expectedIdentityKey: 'linuxdo:reader' },
              true
            ),
          () => true
        )
      ).rejects.toThrow('其他站点');
      await expect(
        runForumSourceReadAttempt(
          'linuxdo',
          makeFetcher(),
          (scopedFetcher) =>
            fetchLinuxDoPollCapabilities({
              fetcher: scopedFetcher,
              userAgent: 'ua',
              expectedIdentityKey: 'linuxdo:reader'
            }),
          () => true
        )
      ).rejects.toThrow('其他站点');
      expect(siteCommit).not.toHaveBeenCalled();
      expect(latestCommit).not.toHaveBeenCalled();
    }
  );

  it('defers accepting /site.json, /session/current.json, and /latest fallback evidence until verified same-origin identity succeeds', async () => {
    const events = captureDiagnosticEvents();
    const siteCommit = vi.fn(async () => undefined);
    const sessionCommit = vi.fn(async () => undefined);
    const latestCommit = vi.fn(async () => undefined);
    const makeFetcher = (username: string, sessionUrl: string, staff = false) =>
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/session/current.json')) {
          const response = withResponseUrl(jsonResponse({ current_user: { username, staff } }), sessionUrl);
          registerForumReadResponseEvidence(init, response, {
            commit: sessionCommit,
            kind: 'fallback',
            ordinal: 1,
            source: 'linuxdo'
          });
          return response;
        }
        if (url.endsWith('/site.json')) {
          const response = withResponseUrl(
            jsonResponse({ site_settings: { poll_maximum_options: 10 } }),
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
        const response = withResponseUrl(
          new Response(preloadedSettingsHtml({ poll_maximum_options: 12 }), {
            headers: { 'content-type': 'text/html' }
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

    try {
      await expect(
        runForumSourceReadAttempt(
          'linuxdo',
          makeFetcher('other-user', 'https://linux.do/session/current.json', true),
          (scopedFetcher) =>
            fetchLinuxDoPollCapabilities({
              fetcher: scopedFetcher,
              userAgent: 'ua',
              expectedIdentityKey: 'linuxdo:reader'
            }),
          () => true
        )
      ).rejects.toMatchObject({ reason: 'account-recheck-required', loginRequired: true });
      expect(siteCommit).not.toHaveBeenCalled();
      expect(sessionCommit).not.toHaveBeenCalled();
      expect(latestCommit).not.toHaveBeenCalled();
      expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);

      const verified = await runForumSourceReadAttempt(
        'linuxdo',
        makeFetcher('reader', 'https://linux.do/session/current.json', true),
        (scopedFetcher) =>
          fetchLinuxDoPollCapabilities({
            fetcher: scopedFetcher,
            userAgent: 'ua',
            expectedIdentityKey: 'linuxdo:reader'
          }),
        () => true
      );
      expect(verified.maxOptions).toBe(12);
      expect(verified.canUseStaffResults).toBe(true);
      expect(siteCommit).toHaveBeenCalledTimes(1);
      expect(sessionCommit).toHaveBeenCalledTimes(1);
      expect(latestCommit).toHaveBeenCalledTimes(1);
    } finally {
      setDiagnosticWriter(null);
    }
  });

  it.each([
    '',
    'https://linux.do/other.json',
    'https://linux.do/login',
    'https://linux.do/session/current.json/',
    'https://linux.do/session/../session/current.json',
    'https://evil.example/session/current.json',
    'http://linux.do/session/current.json',
    'https://evil@linux.do/session/current.json',
    'not-a-valid-url'
  ])(
    'rejects empty, wrong-path, invalid, or off-origin /session/current.json response (%j) without granting permissions or confirming any read evidence',
    async (badSessionUrl) => {
      const events = captureDiagnosticEvents();
      const siteCommit = vi.fn(async () => undefined);
      const sessionCommit = vi.fn(async () => undefined);
      const latestCommit = vi.fn(async () => undefined);
      const makeFetcher = () =>
        vi.fn(async (url: string, init?: RequestInit) => {
          if (url.endsWith('/session/current.json')) {
            const response = withResponseUrl(
              jsonResponse({ current_user: { username: 'reader', staff: true } }),
              badSessionUrl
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
            const response = withResponseUrl(
              jsonResponse({ site_settings: { max_image_size_kb: 4096, poll_maximum_options: 10 } }),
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
          const response = withResponseUrl(
            new Response(preloadedSettingsHtml({ max_image_size_kb: 4096, poll_maximum_options: 12 }), {
              headers: { 'content-type': 'text/html' }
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

      try {
        await expect(
          runForumSourceReadAttempt(
            'linuxdo',
            makeFetcher(),
            (scopedFetcher) =>
              fetchLinuxDoPollCapabilities({
                fetcher: scopedFetcher,
                userAgent: 'ua',
                expectedIdentityKey: 'linuxdo:reader'
              }),
            () => true
          )
        ).rejects.toThrow('其他页面');

        await expect(
          runForumSourceReadAttempt(
            'linuxdo',
            makeFetcher(),
            (scopedFetcher) =>
              loadLinuxDoComposerRules(
                {
                  fetcher: scopedFetcher,
                  userAgent: 'ua',
                  expectedIdentityKey: 'linuxdo:reader'
                },
                true
              ),
            () => true
          )
        ).rejects.toThrow('其他页面');

        expect(siteCommit).not.toHaveBeenCalled();
        expect(sessionCommit).not.toHaveBeenCalled();
        expect(latestCommit).not.toHaveBeenCalled();
        expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);
        expect(events.some((event) => event.recoveryDecision === 'rejected' && event.ordinal === 1)).toBe(true);
      } finally {
        setDiagnosticWriter(null);
      }
    }
  );

  it.each(['', 'https://linux.do/session/current.json'])(
    'preserves Cloudflare challenge detection on /session/current.json with response.url %j without confirming evidence',
    async (sessionUrl) => {
      const siteCommit = vi.fn(async () => undefined);
      const sessionCommit = vi.fn(async () => undefined);
      const latestCommit = vi.fn(async () => undefined);
      const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/session/current.json')) {
          const response = withResponseUrl(
            new Response('<html><title>Just a moment...</title><form id="challenge-form"></form></html>', {
              status: 403,
              headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }
            }),
            sessionUrl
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
          const response = withResponseUrl(jsonResponse({ site_settings: {} }), 'https://linux.do/site.json');
          registerForumReadResponseEvidence(init, response, {
            commit: siteCommit,
            kind: 'fallback',
            ordinal: 2,
            source: 'linuxdo'
          });
          return response;
        }
        const response = withResponseUrl(
          new Response(preloadedSettingsHtml({ poll_maximum_options: 10 }), {
            headers: { 'content-type': 'text/html' }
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
          fetcher,
          (scopedFetcher) =>
            fetchLinuxDoPollCapabilities({
              fetcher: scopedFetcher,
              userAgent: 'ua',
              expectedIdentityKey: 'linuxdo:reader'
            }),
          () => true
        )
      ).rejects.toBeInstanceOf(LinuxDoCloudflareError);
      expect(siteCommit).not.toHaveBeenCalled();
      expect(sessionCommit).not.toHaveBeenCalled();
      expect(latestCommit).not.toHaveBeenCalled();
    }
  );

  it('rejects off-origin /session/current.json challenges as wrong-page errors rather than linux.do verification pages', async () => {
    const sessionCommit = vi.fn(async () => undefined);
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/session/current.json')) {
        const response = withResponseUrl(
          new Response('<html><title>Just a moment...</title></html>', {
            status: 403,
            headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }
          }),
          'https://evil.example/session/current.json'
        );
        registerForumReadResponseEvidence(init, response, {
          commit: sessionCommit,
          kind: 'fallback',
          ordinal: 1,
          source: 'linuxdo'
        });
        return response;
      }
      return withResponseUrl(jsonResponse({}), url);
    });

    const failure = await runForumSourceReadAttempt(
      'linuxdo',
      fetcher,
      (scopedFetcher) =>
        fetchLinuxDoPollCapabilities({
          fetcher: scopedFetcher,
          userAgent: 'ua',
          expectedIdentityKey: 'linuxdo:reader'
        }),
      () => true
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(LinuxDoCloudflareError);
    expect((failure as Error).message).toContain('其他页面');
    expect(sessionCommit).not.toHaveBeenCalled();
  });

  it('rejects a /session/current.json login HTML redirect without confirming read evidence', async () => {
    const events = captureDiagnosticEvents();
    const siteCommit = vi.fn(async () => undefined);
    const sessionCommit = vi.fn(async () => undefined);
    const latestCommit = vi.fn(async () => undefined);
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/session/current.json')) {
        const response = withResponseUrl(
          new Response('<html><form action="/login"></form></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' }
          }),
          'https://linux.do/login'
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
        const response = withResponseUrl(jsonResponse({ site_settings: {} }), 'https://linux.do/site.json');
        registerForumReadResponseEvidence(init, response, {
          commit: siteCommit,
          kind: 'fallback',
          ordinal: 2,
          source: 'linuxdo'
        });
        return response;
      }
      const response = withResponseUrl(
        new Response(preloadedSettingsHtml({ poll_maximum_options: 10 }), {
          headers: { 'content-type': 'text/html' }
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

    try {
      await expect(
        runForumSourceReadAttempt(
          'linuxdo',
          fetcher,
          (scopedFetcher) =>
            fetchLinuxDoPollCapabilities({
              fetcher: scopedFetcher,
              userAgent: 'ua',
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
    } finally {
      setDiagnosticWriter(null);
    }
  });
});
