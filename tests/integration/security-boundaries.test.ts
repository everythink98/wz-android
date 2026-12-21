import { describe, expect, it } from 'vitest';
import { exportReaderBackupJson } from '@/domain/reader/readerBackup';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { buildExternalForumSearchUrl, isExternalForumSearchUrl } from '@/domain/forum/externalSearch';
import { isYaohuoRequestUrl, requireYaohuoRequestUrl } from '@/sources/yaohuo/protocol';
import { isLinuxDoRequestUrl, isLinuxDoBrowserRequestPair } from '@/sources/linuxdo/browserFallback';
import { isNodeSeekRequestUrl, isNodeSeekBrowserRequestPair } from '@/sources/nodeseek/browserFallback';
import { expectExcludes } from '../unit/checks';

const fakeSecret = 'fixed-fake-secret-do-not-leak';

describe('Android App security review guards', () => {
  it('allows authenticated source requests only over HTTPS on expected hosts', () => {
    for (const [site, host, topic, allowed, pair] of [
      ['nodeseek', 'www.nodeseek.com', '/post-123-1', isNodeSeekRequestUrl, isNodeSeekBrowserRequestPair],
      ['linuxdo', 'linux.do', '/t/topic/123', isLinuxDoRequestUrl, isLinuxDoBrowserRequestPair]
    ] as const) {
      const base = `https://${host}`;
      const search = base + '/search';
      const external = buildExternalForumSearchUrl(site, 'codex');
      for (const query of ['test', 'codex']) expect(allowed(`${search}?q=${query}`), site).toBe(true);
      for (const url of [
        `http://${host}/search?q=test`,
        `${base}.evil.example/search`,
        `https://evil.example@${host}/search`,
        `${base}@evil.example/search`,
        external
      ])
        expect(allowed(url), url).toBe(false);
      expect(pair(base + topic, search + '?q=codex'), site).toBe(true);
      expect(pair(external, search), site).toBe(false);
      expect(isExternalForumSearchUrl(buildExternalForumSearchUrl(site, '"AI agent" -windows')), site).toBe(true);
    }
    for (const url of [
      'https://www.google.com/search?q=site%3Alinux.do+codex&start=10',
      'https://www.google.com/search?q=site%3Alinux.do+',
      'https://attacker@www.google.com/search?q=site%3Alinux.do+codex',
      'https://evil.example/search?q=site%3Alinux.do+codex'
    ])
      expect(isExternalForumSearchUrl(url), url).toBe(false);

    const connect = 'https://connect.linux.do/';
    for (const url of [
      'https://linux.do/session/sso_provider?sso=fixed&sig=fixed',
      'https://connect.linux.do/discourse/sso_callback?sso=fixed&sig=fixed',
      connect
    ])
      expect(isLinuxDoBrowserRequestPair(url, connect), url).toBe(true);
    expect(isLinuxDoBrowserRequestPair('https://example.com/callback', connect)).toBe(false);

    const path = '/bbs/book_view.aspx?id=1';
    for (const host of ['yaohuo.me', 'www.yaohuo.me']) {
      const url = 'https://' + host + path;
      expect(isYaohuoRequestUrl(url), url).toBe(true);
      expect(requireYaohuoRequestUrl(url)).toBe('https://www.yaohuo.me/bbs/book_view.aspx?id=1');
    }
    for (const origin of [
      'https://sub.yaohuo.me',
      'http://yaohuo.me',
      'https://yaohuo.me.evil.example',
      'https://evil.example@yaohuo.me'
    ]) {
      expect(isYaohuoRequestUrl(origin + path), origin).toBe(false);
    }
  });

  it('removes sensitive keys and URL parameters from Android backup JSON', () => {
    const queryKeys = ['token', 'authToken', 'sessionId', 'csrfToken', 'access-token', 'connect.sid'];
    const query = queryKeys.map((key) => key + '=' + fakeSecret).join('&');
    const exported = exportReaderBackupJson({
      version: 2,
      favorites: {
        one: {
          savedAt: '2026-06-06T00:00:00.000Z',
          topic: {
            source: 'nodeseek',
            id: '1',
            title: '安全测试',
            url: `https://www.nodeseek.com/post-1-1?${query}&ok=1`,
            createdAt: '2026-06-06T00:00:00.000Z',
            cookie: fakeSecret,
            session: fakeSecret,
            csrf: fakeSecret
          }
        }
      },
      history: {},
      followedUsers: {},
      deletedRecords: {
        favorites: {},
        history: {},
        followedUsers: {}
      },
      settings: {},
      token: fakeSecret,
      password: fakeSecret,
      sid: fakeSecret,
      sidyaohuo: fakeSecret,
      csrf: fakeSecret
    });

    expect(exported).not.toContain(fakeSecret);
    expectExcludes(exported, ...queryKeys, 'password', 'sidyaohuo');
    expect(exported).toContain('https://www.nodeseek.com/post-1-1');
  });

  it('does not export server proxy settings in Android backup JSON', () => {
    const exported = exportReaderBackupJson({
      ...createEmptyReaderData(),
      networkProxy: {
        enabled: true,
        activeId: 'tg',
        profiles: [
          {
            id: 'tg',
            name: 'TG',
            protocol: 'socks5',
            host: 'proxy.example.com',
            port: 1080,
            username: 'demo-user',
            password: fakeSecret
          }
        ]
      },
      'network-proxy-settings': fakeSecret
    });

    expectExcludes(exported, 'networkProxy', 'network-proxy-settings', 'proxy.example.com', '1080', 'demo-user');
    expect(exported).not.toContain(fakeSecret);
  });
});
