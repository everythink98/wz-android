import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDataImageUrl } from '@/domain/forum/html';

const { getDefaultUserAgent } = vi.hoisted(() => ({
  getDefaultUserAgent: vi.fn(async () => 'native-provider-user-agent')
}));

vi.mock('@/platform/android/androidWebViewUserAgent', () => ({
  getDefaultAndroidWebViewUserAgent: getDefaultUserAgent
}));

import {
  forumMediaPlayerSourceFromUrl,
  imageRequestHeadersForUrl,
  imageSourceFromUrl,
  isHttpOrHttpsUrl
} from './imageRequestSource';
import { isPreviewableImageUrl } from './imagePreviewCatalog';

const publicMediaContext = { contentSource: null, readLane: 'public' as const, sessionIdentity: 'public:0' } as const;

const nodeSeekMediaContext = {
  contentSource: 'nodeseek',
  readLane: 'authenticated' as const,
  sessionIdentity: 'nodeseek:4'
} as const;

describe('image request source', () => {
  beforeEach(() => {
    getDefaultUserAgent.mockReset();
    getDefaultUserAgent.mockResolvedValue('native-provider-user-agent');
  });

  it.each(['audio', 'video'] as const)(
    'prepares the actual default %s profile before the cacheable player source',
    async (kind) => {
      let resolveUserAgent: ((value: string) => void) | undefined;
      getDefaultUserAgent.mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveUserAgent = resolve;
          })
      );
      const source = forumMediaPlayerSourceFromUrl('https://cdn.example.com/media', {
        kind,
        mediaContext: nodeSeekMediaContext,
        runtimeGeneration: 7
      });
      let prepared = false;
      void source.then(() => {
        prepared = true;
      });
      await Promise.resolve();
      expect(prepared).toBe(false);
      resolveUserAgent?.('resolved-browser-identity');
      expect(await source).toMatchObject({
        useCaching: true,
        headers: { 'User-Agent': 'resolved-browser-identity', 'X-WZ-Read-Network-Generation': '7' }
      });
      expect(getDefaultUserAgent).toHaveBeenCalledTimes(1);
    }
  );

  it('requests the declared HLS representation separately from old cached video bytes', async () => {
    const source = await forumMediaPlayerSourceFromUrl('https://www.yaohuo.me/video/play?id=9', {
      kind: 'video',
      contentType: 'hls',
      mediaContext: publicMediaContext,
      runtimeGeneration: 7
    });
    expect(source).toMatchObject({
      contentType: 'hls',
      useCaching: true,
      headers: {
        Accept: expect.stringContaining('application/vnd.apple.mpegurl'),
        'X-WZ-Forum-Media-Identity': 'player-v2:public:0'
      }
    });
  });

  it('keeps svg data images out of preview and saving', () => {
    expect(isPreviewableImageUrl('data:image/png;base64,abc')).toBe(true);
    expect(isPreviewableImageUrl('data:image/svg+xml;base64,abc')).toBe(false);
    expect(isPreviewableImageUrl('data:image/webp;base64,ok')).toBe(true);
    expect(parseDataImageUrl('data:image/svg+xml;base64,abc')).toBeNull();
  });

  it('allows external opening only for http and https URLs', () => {
    expect(isHttpOrHttpsUrl('https://example.com/topic/1')).toBe(true);
    expect(isHttpOrHttpsUrl('http://example.com/status')).toBe(true);
    expect(isHttpOrHttpsUrl('HTTPS://EXAMPLE.COM')).toBe(true);
    expect(isHttpOrHttpsUrl('mailto:test@example.com')).toBe(false);
    expect(isHttpOrHttpsUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpOrHttpsUrl('data:text/html,hello')).toBe(false);
    expect(isHttpOrHttpsUrl('/relative/path')).toBe(false);
    expect(isHttpOrHttpsUrl(undefined)).toBe(false);
  });

  const nodeSeekHeaders = {
    Accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
    'Accept-Language': expect.any(String),
    Referer: 'https://www.nodeseek.com/',
    'X-WZ-Forum-Media-Identity': 'nodeseek:4',
    'X-WZ-Forum-Media-Source': 'nodeseek'
  };

  it.each([
    'https://i.111666.best/image/a.webp',
    'https://future-cdn.example/image/a.webp',
    'https://www.nodeseek.com/avatar/48872.png',
    'https://www.nodeseek.com/static/image/sticker/emoji/00.webm'
  ])('uses the NodeSeek profile without JS cookies or default User-Agent on %s', (uri) => {
    const options = { mediaContext: nodeSeekMediaContext };
    expect(imageRequestHeadersForUrl(uri, options)).toEqual(nodeSeekHeaders);
    expect(imageSourceFromUrl(uri, options)).toEqual({
      uri,
      cacheKey: expect.stringMatching(/\S/),
      headers: nodeSeekHeaders
    });
  });

  it('follows the original document referrer contract for all four topic sources', () => {
    const yaohuoHeaders = imageRequestHeadersForUrl(
      'https://cdn.waimaimingtang.com/file/images/bwc/20260809205204-e60bd8a4a2.jpg',
      {
        mediaContext: {
          contentSource: 'yaohuo',
          readLane: 'authenticated' as const,
          sessionIdentity: 'yaohuo:4',
          referrer: {
            documentUrl: 'https://www.yaohuo.me/bbs-1571096.html',
            documentPolicy: 'same-origin'
          }
        },
        referrerPolicy: 'no-referrer'
      }
    );
    const v2exHeaders = imageRequestHeadersForUrl('https://i.imgur.com/PxlOHiu.jpeg', {
      mediaContext: {
        contentSource: 'v2ex',
        readLane: 'public' as const,
        sessionIdentity: 'public:0',
        referrer: { documentUrl: 'https://www.v2ex.com/t/1233346' }
      },
      referrerPolicy: 'no-referrer'
    });
    const nodeSeekDocument = imageRequestHeadersForUrl('https://im.legend.moe/topic.webp', {
      mediaContext: {
        contentSource: 'nodeseek',
        readLane: 'authenticated' as const,
        sessionIdentity: 'nodeseek:4',
        referrer: { documentUrl: 'https://www.nodeseek.com/post-857589-1' }
      }
    });
    const linuxDoHeaders = imageRequestHeadersForUrl('https://cdn.ldstatic.com/topic.png', {
      mediaContext: {
        contentSource: 'linuxdo',
        readLane: 'authenticated' as const,
        sessionIdentity: 'linuxdo:4',
        referrer: {
          documentUrl: 'https://linux.do/t/topic/847468',
          documentPolicy: 'strict-origin-when-cross-origin'
        }
      }
    });
    const linuxdoHeaders = imageRequestHeadersForUrl('https://linux.do/uploads/default/optimized/topic.jpeg', {
      mediaContext: {
        contentSource: 'linuxdo',
        readLane: 'authenticated' as const,
        sessionIdentity: 'linuxdo:4',
        referrer: {
          documentUrl: 'https://linux.do/t/topic/263',
          documentPolicy: 'strict-origin-when-cross-origin'
        }
      }
    });

    expect(yaohuoHeaders).not.toHaveProperty('Referer');
    expect(v2exHeaders).not.toHaveProperty('Referer');
    expect(nodeSeekDocument).toHaveProperty('Referer', 'https://www.nodeseek.com/');
    expect(linuxDoHeaders).toHaveProperty('Referer', 'https://linux.do/');
    expect(linuxdoHeaders).toHaveProperty('Referer', 'https://linux.do/t/topic/263');
  });

  it.each([
    ['no-referrer', 'https://forum.example.com/media.png', undefined],
    ['no-referrer-when-downgrade', 'http://cdn.example.com/media.png', undefined],
    ['no-referrer-when-downgrade', 'https://cdn.example.com/media.png', 'https://forum.example.com/t/42?q=1'],
    ['origin', 'http://cdn.example.com/media.png', 'https://forum.example.com/'],
    ['origin-when-cross-origin', 'https://forum.example.com/media.png', 'https://forum.example.com/t/42?q=1'],
    ['origin-when-cross-origin', 'https://cdn.example.com/media.png', 'https://forum.example.com/'],
    ['same-origin', 'https://cdn.example.com/media.png', undefined],
    ['same-origin', 'https://forum.example.com/media.png', 'https://forum.example.com/t/42?q=1'],
    ['strict-origin', 'http://cdn.example.com/media.png', undefined],
    ['strict-origin', 'https://cdn.example.com/media.png', 'https://forum.example.com/'],
    ['strict-origin-when-cross-origin', 'https://forum.example.com/media.png', 'https://forum.example.com/t/42?q=1'],
    ['strict-origin-when-cross-origin', 'https://cdn.example.com/media.png', 'https://forum.example.com/'],
    ['strict-origin-when-cross-origin', 'http://cdn.example.com/media.png', undefined],
    ['unsafe-url', 'http://cdn.example.com/media.png', 'https://forum.example.com/t/42?q=1']
  ] as const)('applies %s to %s', (documentPolicy, mediaUrl, expectedReferer) => {
    const headers = imageRequestHeadersForUrl(mediaUrl, {
      mediaContext: {
        contentSource: 'v2ex',
        readLane: 'public' as const,
        sessionIdentity: 'public:0',
        referrer: {
          documentUrl: 'https://user:password@forum.example.com/t/42?q=1#reply',
          documentPolicy
        }
      }
    });

    expect(headers?.Referer).toBe(expectedReferer);
  });

  it('carries the effective redirect policy for images and HLS when the initial Referer is identical', async () => {
    const mediaContext = {
      ...nodeSeekMediaContext,
      referrer: { documentUrl: 'https://same.test/t/42?q=1#reply', documentPolicy: 'same-origin' }
    } as const;
    const image = imageRequestHeadersForUrl('https://same.test/image', { mediaContext });
    const video = await forumMediaPlayerSourceFromUrl('https://same.test/live.m3u8', {
      kind: 'video',
      runtimeGeneration: 7,
      mediaContext,
      referrerPolicy: 'origin-when-cross-origin'
    });
    expect(image).toMatchObject({
      Referer: 'https://same.test/t/42?q=1',
      'X-WZ-Forum-Media-Referrer-Policy': 'same-origin'
    });
    expect(video.headers).toMatchObject({
      Referer: image?.Referer,
      'X-WZ-Forum-Media-Referrer-Policy': 'origin-when-cross-origin'
    });
  });

  it('does not reintroduce a stale document or policy from a reused native source', () => {
    const baseSource = {
      headers: {
        referer: 'https://same.test/old',
        'x-wz-forum-media-referrer-policy': 'unsafe-url',
        'User-Agent': 'test'
      }
    };
    const source = imageSourceFromUrl('https://same.test/new.png', {
      baseSource,
      mediaContext: nodeSeekMediaContext,
      referrerPolicy: 'no-referrer'
    });
    expect(source.headers).toHaveProperty('User-Agent', 'test');
    expect(source.headers).not.toHaveProperty('Referer');
    expect(source.headers).not.toHaveProperty('referer');
    expect(source.headers).not.toHaveProperty('x-wz-forum-media-referrer-policy');
    expect(baseSource.headers.referer).toBe('https://same.test/old');
  });

  it('separates image cache identity by the effective Referer and its permissions on redirects', () => {
    const url = 'https://i.imgur.com/PxlOHiu.jpeg';
    const mediaContext = {
      contentSource: 'v2ex',
      readLane: 'public' as const,
      sessionIdentity: 'public:0',
      referrer: { documentUrl: 'https://www.v2ex.com/t/1233346' }
    } as const;

    const keys = (['no-referrer', 'strict-origin', 'origin'] as const).map(
      (referrerPolicy) => imageSourceFromUrl(url, { mediaContext, referrerPolicy }).cacheKey
    );
    for (const key of keys) expect(key).toMatch(/\S/);
    expect(new Set(keys).size).toBe(keys.length);
    const anotherSite = { ...mediaContext, referrer: { documentUrl: 'https://other.invalid/topic' } };
    expect(imageSourceFromUrl(url, { mediaContext: anotherSite, referrerPolicy: 'origin' }).cacheKey).not.toBe(keys[2]);
  });

  it('separates Expo cache and in-flight request identity by session epoch', () => {
    const uri = 'https://www.nodeseek.com/uploads/private.png';
    const request = (sessionIdentity: string, target = uri) => {
      const mediaContext = { ...nodeSeekMediaContext, sessionIdentity };
      const image = imageSourceFromUrl(target, { mediaContext, nodeSeekUserAgent: 'Node UA' });
      expect(image).toMatchObject({ uri: target, headers: { 'X-WZ-Forum-Media-Identity': sessionIdentity } });
      expect(image.cacheKey).toMatch(/\S/);
      return image.cacheKey;
    };
    const first = request('nodeseek:4');
    expect(request('nodeseek:5')).not.toBe(first);
    expect(request('nodeseek:4', uri + '?v=2')).not.toBe(first);
    expect(request('nodeseek:4')).toBe(first);
  });

  it('uses the selected read lane for the same NodeSeek attachment', () => {
    const url = 'https://www.nodeseek.com/api/attachments/123';
    const keys = (['public', 'authenticated'] as const).map((readLane) => {
      const mediaContext = { ...nodeSeekMediaContext, readLane, sessionIdentity: 'nodeseek:4:' + readLane };
      const image = imageSourceFromUrl(url, { mediaContext, nodeSeekUserAgent: 'WZ-Media-Test' });
      expect(image.headers).toMatchObject({
        'X-WZ-Forum-Media-Source': readLane === 'public' ? 'anonymous' : 'nodeseek'
      });
      expect(image.headers).not.toHaveProperty('Cookie');
      expect(image.cacheKey).toMatch(/\S/);
      return image.cacheKey;
    });
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('uses a safe language fallback when the platform locale is unavailable', async () => {
    const dateTimeFormat = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => {
      throw new Error('locale unavailable');
    });
    vi.resetModules();

    try {
      const reloaded = await import('./imageRequestSource');
      expect(
        reloaded.imageRequestHeadersForUrl('https://cdn.example.com/image.webp', {
          mediaContext: publicMediaContext
        })
      ).toMatchObject({ 'Accept-Language': 'en-US,en;q=0.9' });
    } finally {
      dateTimeFormat.mockRestore();
      vi.resetModules();
    }
  });
});
