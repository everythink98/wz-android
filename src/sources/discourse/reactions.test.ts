import { describe, expect, it } from 'vitest';

import { discourseEmojiUrlMapFromData } from './reactions';
import { discourseReactionStats } from '@/domain/forum/discourseReactions';

describe('portable Discourse reaction presentation', () => {
  it('renders reactions with the current site emoji catalog', () => {
    const item = {
      likeCount: 5,
      reactionSummary: [{ id: '+1', count: 2 }]
    };
    expect(
      discourseReactionStats(item, {
        heart: 'https://linux.do/images/emoji/twitter/heart.png?v=15',
        '+1': 'https://linux.do/images/emoji/twitter/+1.png?v=15'
      })
    ).toEqual([
      {
        id: 'heart',
        label: 'heart',
        value: 5,
        imageUrl: 'https://linux.do/images/emoji/twitter/heart.png?v=15'
      },
      {
        id: '+1',
        label: '+1',
        value: 2,
        imageUrl: 'https://linux.do/images/emoji/twitter/+1.png?v=15'
      }
    ]);
  });

  it('parses a site-owned emoji catalog into absolute urls', () => {
    expect(
      discourseEmojiUrlMapFromData(
        {
          custom: [{ name: 'temple', url: '/uploads/default/original/temple.png?v=15' }],
          people: [{ name: '+1', url: '/images/emoji/twitter/+1.png?v=15' }],
          ignored: { name: 'bad' }
        },
        'https://linux.do'
      )
    ).toEqual({
      '+1': 'https://linux.do/images/emoji/twitter/+1.png?v=15',
      temple: 'https://linux.do/uploads/default/original/temple.png?v=15'
    });
  });

  it('derives the five skin tones after the original linux.do catalog entries', () => {
    const urls = discourseEmojiUrlMapFromData(
      {
        'people_&_body': [{ name: '+1', tonable: true, url: '/images/emoji/twemoji/+1.png?v=16' }],
        'smileys_&_emotion': [{ name: 'heart', tonable: false, url: '/images/emoji/twemoji/heart.png?v=16' }],
        b站: [
          {
            name: 'bili_057',
            url: '//linuxdo-uploads.s3.ldstatic.com/original/3X/1/a/1a9f6c30e88a7901b721fffc1aaeec040f54bdf3.png'
          }
        ]
      },
      'https://linux.do'
    );
    expect(Object.keys(urls)).toEqual(['+1', 'heart', 'bili_057', '+1:t2', '+1:t3', '+1:t4', '+1:t5', '+1:t6']);
    expect(urls['+1']).toBe('https://linux.do/images/emoji/twemoji/+1.png?v=16');
    for (const tone of [2, 3, 4, 5, 6]) {
      expect(urls['+1:t' + tone]).toBe('https://linux.do/images/emoji/twemoji/+1/' + tone + '.png?v=16');
    }
  });

  it('does not invent variants for unsafe URLs, non-PNG paths or a malformed tone flag', () => {
    const urls = discourseEmojiUrlMapFromData(
      {
        'people_&_body': [
          { name: '+1', tonable: true, url: 'http://example.com/thumb.png' },
          { name: '-1', tonable: true, url: '/thumb.gif?icon=thumb.png' },
          { name: 'waving_hand', tonable: 'true', url: '/images/emoji/twemoji/waving_hand.png?v=16' }
        ]
      },
      'https://linux.do'
    );
    expect(Object.keys(urls)).toEqual(['-1', 'waving_hand']);
  });

  it('keeps HTTPS catalog images but drops local, executable, and cleartext sources', () => {
    const urls = discourseEmojiUrlMapFromData(
      {
        custom: [
          { name: 'relative', url: '/uploads/site.png' },
          { name: 'cdn', url: '//cdn.example/icon.png' },
          { name: 'local', url: 'file:///private.png' },
          { name: 'content', url: 'content://example/document/1' },
          { name: 'cleartext', url: 'http://example.com/pixel.png' },
          { name: 'inline', url: 'data:image/png;base64,abc' },
          { name: 'script', url: 'javascript:void(0)' }
        ]
      },
      'https://linux.do'
    );
    expect(urls).toEqual({ relative: 'https://linux.do/uploads/site.png', cdn: 'https://cdn.example/icon.png' });
  });

  it('falls back to a readable label when a reaction is absent from the catalog', () => {
    expect(
      discourseReactionStats({
        reactionSummary: [{ id: 'unknown_custom', count: 1 }]
      })
    ).toEqual([
      {
        id: 'unknown_custom',
        label: 'unknown custom',
        value: 1
      }
    ]);
  });
});
