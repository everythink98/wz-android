import { jsonResponse } from '../../../tests/helpers/jsonResponse';
import { describe, expect, it, vi } from 'vitest';
import { fetchLinuxDoPollCapabilities, normalizeLinuxDoPollCapabilities } from './pollCapabilities';

describe('LinuxDo poll capabilities', () => {
  it.each([
    () => new Response('', { status: 404 }),
    () => Response.json({ current_user: null }),
    () => new Response('denied', { status: 403, headers: { 'Discourse-Logged-Out': '1' } })
  ])('requests account recheck only for a recognized current-session logout', async (session) => {
    const fetcher = async (url: string) => (url.endsWith('/session/current.json') ? session() : Response.json({}));
    await expect(fetchLinuxDoPollCapabilities({ fetcher, userAgent: 'test' })).rejects.toMatchObject({
      reason: 'account-recheck-required'
    });
  });

  it('preserves an ordinary current-session permission denial', async () => {
    const fetcher = async (url: string) =>
      url.endsWith('/session/current.json')
        ? Response.json({ error_type: 'permission_denied' }, { status: 403 })
        : Response.json({});
    await expect(fetchLinuxDoPollCapabilities({ fetcher, userAgent: 'test' })).rejects.toMatchObject({
      reason: 'permission'
    });
  });

  it.each([401, 403])('cannot infer logout from HTTP %s alone', async (status) => {
    const fetcher = async (url: string) =>
      url.endsWith('/session/current.json') ? new Response('', { status }) : Response.json({});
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

  it('loads site and current-session facts through the existing LinuxDo action client', async () => {
    const fetcher = vi.fn(async (url: string) =>
      url.endsWith('/site.json')
        ? jsonResponse({ groups: [{ id: 10, name: 'trust_level_1', display_name: '信任级别 1' }] })
        : jsonResponse({ current_user: { staff: false } })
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
        return jsonResponse({ current_user: { username: 'fixture', ...current } });
      return jsonResponse({ groups: [{ id: 11, name: 'site-directory-only' }] });
    });
    const rules = await fetchLinuxDoPollCapabilities({
      fetcher,
      userAgent: 'ua',
      expectedIdentityKey: 'linuxdo:fixture'
    });
    expect(rules.viewerGroups).toEqual(expected);
  });
});
