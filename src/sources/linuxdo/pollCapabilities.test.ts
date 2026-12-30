import { composerResponses, currentSession } from '../../../tests/helpers/linuxDoComposerFallback';
import { jsonResponse } from '../../../tests/helpers/jsonResponse';
import { describe, expect, it, vi } from 'vitest';
import type { Fetcher } from '@/platform/network/request';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import {
  settingsResponse,
  withLinuxDoFallback,
  withResponseUrl
} from '../../../tests/helpers/linuxDoComposerResponses';
import { runForumSourceReadAttempt } from '@/sources/forumSourceReadAttempt';
import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { fetchLinuxDoPollCapabilities, normalizeLinuxDoPollCapabilities } from './pollCapabilities';
import { expectCalledOnce, expectNoCalls } from '../../../tests/unit/checks';

const reader = { userAgent: 'ua', expectedIdentityKey: 'linuxdo:reader' };
function readPollCapabilities(transport: Fetcher) {
  return runForumSourceReadAttempt(
    'linuxdo',
    transport,
    (fetcher) => fetchLinuxDoPollCapabilities({ ...reader, fetcher }),
    () => true
  );
}

describe('LinuxDo poll capabilities', () => {
  it.each([
    ['session 404', () => new Response('', { status: 404 })],
    ['null current user', () => Response.json({ current_user: null })],
    ['explicit logout', () => new Response('denied', { status: 403, headers: { 'Discourse-Logged-Out': '1' } })]
  ] as const)('requests account recheck on %s', async (_reason, session) => {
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
  it('does not infer poll permission from an absent or satisfied trust threshold', () => {
    const normalize = (level: unknown, threshold: unknown) =>
      normalizeLinuxDoPollCapabilities(
        { site_settings: { poll_enabled: true, poll_minimum_trust_level_to_create: threshold } },
        { current_user: { trust_level: level } }
      );
    for (const missing of [null, '', ' ']) {
      const rules = normalize(2, missing);
      expect(rules).not.toHaveProperty('minTrust');
      expect(rules.canCreate).toBeUndefined();
      expect(normalize(missing, 0).canCreate).toBeUndefined();
    }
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

  it.each([
    [true, undefined],
    [[1], undefined],
    [10, 10],
    ['10', 10]
  ])('only enforces a numeric poll maximum from settings %j', (poll_maximum_options, expected) => {
    const rules = normalizeLinuxDoPollCapabilities({ site_settings: { poll_maximum_options } }, {});
    expect(rules.maxOptions).toBe(expected);
  });

  it('filters invalid group IDs and reads the current staff permission', () => {
    expect(
      normalizeLinuxDoPollCapabilities(
        {
          groups: [
            { id: 0, name: 'zero' },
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

  it('bounds the raw group list at 1000 entries before discarding invalid rows', () => {
    const groups = [...Array(999).fill(null), { id: 1000, name: 'last' }, { id: 1001, name: 'outside' }];
    expect(normalizeLinuxDoPollCapabilities({ groups }, {}).groups).toEqual([
      { id: 1000, name: 'last', displayName: 'last' }
    ]);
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
            return withLinuxDoFallback(init, response, { commit, ordinal: 1 });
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

  it('defers accepting /site.json, /session/current.json, and /latest fallback evidence until verified same-origin identity succeeds', async () => {
    const events = captureDiagnosticEvents();
    const { makeFetcher, siteCommit, sessionCommit, latestCommit } = composerResponses(
      { poll_maximum_options: 10 },
      () => settingsResponse({ poll_maximum_options: 12 }, 'https://linux.do/latest')
    );
    const asStaff = (username: string) => makeFetcher(currentSession({ username, staff: true }));

    try {
      const offline = new Error('offline');
      const noSession = makeFetcher(() => {
        throw offline;
      });
      await expect(readPollCapabilities(noSession)).rejects.toBe(offline);
      expectNoCalls({ siteCommit, sessionCommit, latestCommit });

      await expect(readPollCapabilities(asStaff('other-user'))).rejects.toMatchObject({
        reason: 'account-recheck-required',
        loginRequired: true
      });
      expectNoCalls({ siteCommit, sessionCommit, latestCommit });
      expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);

      const verified = await readPollCapabilities(asStaff('reader'));
      expect(verified.maxOptions).toBe(12);
      expect(verified.canUseStaffResults).toBe(true);
      expectCalledOnce({ siteCommit, sessionCommit, latestCommit });
    } finally {
      setDiagnosticWriter(null);
    }
  });

  it.each(['', 'https://linux.do/session/current.json', 'https://evil.example/session/current.json'])(
    'accepts a current-session challenge only when it cannot be attributed to another origin (%j)',
    async (sessionUrl) => {
      const { makeFetcher, siteCommit, sessionCommit, latestCommit } = composerResponses({}, () =>
        settingsResponse({ poll_maximum_options: 10 }, 'https://linux.do/latest')
      );
      const fetcher = makeFetcher(() =>
        withResponseUrl(
          new Response('<html><title>Just a moment...</title><form id="challenge-form"></form></html>', {
            status: 403,
            headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }
          }),
          sessionUrl
        )
      );

      const read = readPollCapabilities(fetcher);
      if (sessionUrl.startsWith('https://evil.example')) {
        await expect(read).rejects.toThrow('其他页面');
        await expect(read).rejects.not.toBeInstanceOf(LinuxDoCloudflareError);
      } else await expect(read).rejects.toBeInstanceOf(LinuxDoCloudflareError);
      expectNoCalls({ siteCommit, sessionCommit, latestCommit });
    }
  );

  it('rejects a /session/current.json login HTML redirect without confirming read evidence', async () => {
    const events = captureDiagnosticEvents();
    const { makeFetcher, siteCommit, sessionCommit, latestCommit } = composerResponses({}, () =>
      settingsResponse({ poll_maximum_options: 10 }, 'https://linux.do/latest')
    );
    const fetcher = makeFetcher(() =>
      withResponseUrl(
        new Response('<html><form action="/login"></form></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' }
        }),
        'https://linux.do/login'
      )
    );

    try {
      await expect(readPollCapabilities(fetcher)).rejects.toThrow('其他页面');
      expectNoCalls({ siteCommit, sessionCommit, latestCommit });
      expect(events.some((event) => event.recoveryDecision === 'accepted')).toBe(false);
      expect(events.some((event) => event.recoveryDecision === 'rejected' && event.ordinal === 1)).toBe(true);
    } finally {
      setDiagnosticWriter(null);
    }
  });
});
