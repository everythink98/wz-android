import { describe, expect, it } from 'vitest';
import {
  FORUM_MEDIA_IDENTITY_HEADER,
  forumMediaIdentityHeaderValue,
  forumMediaTargetClass
} from './mediaRequestContext';
import {
  FORUM_READ_SOURCE_HEADER,
  withBrowserFetchIntent,
  withNativeForumReadIntent
} from '@/platform/network/browserFetchIntent';

describe('forum media request identity', () => {
  it('carries the opaque session epoch in a dedicated Glide model header', () => {
    expect(FORUM_MEDIA_IDENTITY_HEADER).toBe('X-WZ-Forum-Media-Identity');
    expect(
      forumMediaIdentityHeaderValue({
        contentSource: 'nodeseek',
        readLane: 'authenticated' as const,
        sessionIdentity: 'nodeseek:41'
      })
    ).toBe('nodeseek:41');
    expect(forumMediaIdentityHeaderValue(null)).toBe('public:0');
  });
});

describe('forum media diagnostics classification', () => {
  it.each(['nodeseek.com', 'www.nodeseek.com', 'cdn.www.nodeseek.com', 'cdn.nodeseek.com'])(
    'agrees on the NodeSeek host %s at both boundaries',
    (host) => {
      const url = `https://${host}/image.png`;
      const init = withBrowserFetchIntent({}, { owner: 'topic', priority: 'foreground' });
      expect(forumMediaTargetClass(url, 'nodeseek')).toBe('same-source');
      expect(new Headers(withNativeForumReadIntent(url, init)?.headers).get(FORUM_READ_SOURCE_HEADER)).toBe('nodeseek');
      for (const other of [
        `http://${host}/image.png`,
        `https://user@${host}/image.png`,
        `https://${host}.example.com/image.png`
      ]) {
        expect(new Headers(withNativeForumReadIntent(other, init)?.headers).has(FORUM_READ_SOURCE_HEADER)).toBe(false);
      }
      expect(forumMediaTargetClass(`https://${host}.example.com/image.png`, 'nodeseek')).toBe('unmanaged');
    }
  );
  it('classifies targets without exposing their URLs', () => {
    expect(forumMediaTargetClass('https://cdn.linux.do/image.png', 'linuxdo')).toBe('same-source');
    expect(forumMediaTargetClass('https://www.nodeseek.com/image.png', 'linuxdo')).toBe('cross-source');
    expect(forumMediaTargetClass('https://cdn.example.com/image.png', 'linuxdo')).toBe('unmanaged');
    expect(forumMediaTargetClass('data:image/png;base64,AA==', 'linuxdo')).toBe('data');
  });
});
