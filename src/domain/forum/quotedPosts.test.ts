import { describe, expect, it } from 'vitest';
import {
  discourseQuotedPostMetadataFromNode,
  discourseQuotedPostReferenceFromAttributes,
  quotedPostReferenceFromReply,
  quotedPostReferenceKey,
  replyForQuotedPost,
  topicForQuotedPost
} from './quotedPosts';
import type { Reply } from './models';
import { parseForumContentHtml } from './html';

function quoteMetadata(html: string) {
  const quote = parseForumContentHtml(html).querySelector('aside');
  if (!quote) throw new Error('Expected a quoted post.');
  return discourseQuotedPostMetadataFromNode(quote, 'linuxdo');
}

describe('quoted post contract', () => {
  it('does not borrow the nested quote author or topic link for its outer excerpt', () => {
    const metadata = quoteMetadata(
      '<aside class="quote" data-topic="42" data-post="3"><blockquote>Outer <aside class="quote" data-topic="84" data-post="7"><div class="title">Other: <a href="/t/topic/84">Nested</a></div></aside></blockquote></aside>'
    );
    expect(metadata?.reference).toEqual({ source: 'linuxdo', topicId: '42', postNumber: 3 });
    expect(metadata?.author).toBeUndefined();
    expect(metadata?.topicUrl).toBeUndefined();
  });
  it.each([
    {
      src: '/user_avatar/linux.do/alice/48/1.png',
      avatar: 'https://linux.do/user_avatar/linux.do/alice/48/1.png'
    },
    {
      src: '//cdn.ldstatic.com/user_avatar/linux.do/alice/48/1.png',
      avatar: 'https://cdn.ldstatic.com/user_avatar/linux.do/alice/48/1.png'
    },
    { src: 'http://cdn.example/alice.png', avatar: 'http://cdn.example/alice.png' },
    { src: 'https://cdn.example/alice.png', avatar: 'https://cdn.example/alice.png' },
    { src: 'javascript:alert(1)', avatar: undefined },
    { src: 'file:///tmp/alice.png', avatar: undefined },
    { src: 'data:image/png;base64,iVBORw0KGgo=', avatar: undefined }
  ])('retains only resolved HTTP author avatars from "$src"', ({ src, avatar }) => {
    const metadata = quoteMetadata(
      '<aside class="quote" data-topic="42" data-post="1" data-username="alice">' +
        `<div class="title"><img class="avatar" src="${src}"></div></aside>`
    );

    expect(metadata?.author).toEqual({
      label: 'alice',
      username: 'alice',
      ...(avatar ? { avatar } : {})
    });
  });

  it.each([
    { attribute: ' data-display-name="山月"', title: 'alice:', label: '山月' },
    { attribute: '', title: '山 月：', label: '山 月' }
  ])('keeps the quoted display name "$label" separate from its account', ({ attribute, title, label }) => {
    const metadata = quoteMetadata(
      `<aside class="quote" data-topic="42" data-post="2" data-username="alice"${attribute}>` +
        `<div class="title"><img src="/user_avatar/linux.do/alice/48/1.png">${title}</div></aside>`
    );
    expect(metadata?.author).toMatchObject({ label, username: 'alice' });
  });

  it('uses a valid quote reference without a URL and refuses conflicting topic URLs', () => {
    const reference = { source: 'linuxdo' as const, topicId: '42', postNumber: 6 };
    expect(topicForQuotedPost({ reference })).toMatchObject({
      source: 'linuxdo',
      id: '42',
      url: 'https://linux.do/t/42'
    });
    expect(topicForQuotedPost({ reference, topicUrl: '/t/topic/42/6' }, 'https://linux.do/t/99')).toMatchObject({
      id: '42'
    });
    for (const topicUrl of ['https://linux.do/t/99', 'https://www.v2ex.com/t/42', 'https://evil.example/t/42']) {
      expect(topicForQuotedPost({ reference, topicUrl })).toBeNull();
      const metadata = quoteMetadata(
        '<aside class="quote" data-topic="42" data-post="6">' +
          `<div class="title"><a href="/u/alice">alice</a>: <a href="${topicUrl}">Quoted topic</a></div></aside>`
      );
      expect(metadata?.topicUrl).toBe(topicUrl);
      expect(metadata && topicForQuotedPost(metadata)).toBeNull();
    }
    expect(topicForQuotedPost({ reference: { ...reference, topicId: '../42' } })).toBeNull();
  });
  it('normalizes topic-body and reply quotes to the same reference shape', () => {
    const topicBodyReference = discourseQuotedPostReferenceFromAttributes(
      'linuxdo',
      {
        'data-topic': '2427021',
        'data-post': '1'
      },
      '2427605'
    );
    const replyReference = quotedPostReferenceFromReply('linuxdo', '2427605', 1);

    expect(topicBodyReference).toEqual({ source: 'linuxdo', topicId: '2427021', postNumber: 1 });
    expect(
      discourseQuotedPostReferenceFromAttributes(
        'linuxdo',
        {
          'data-post': '2'
        },
        '42'
      )
    ).toEqual({ source: 'linuxdo', topicId: '42', postNumber: 2 });
    expect(replyReference).toEqual({ source: 'linuxdo', topicId: '2427605', postNumber: 1 });
  });

  it('prefers the local reply only for the same site, topic and floor', () => {
    const currentReply: Reply = {
      author: 'current',
      contentHtml: '<p>current</p>',
      createdAt: '2026-08-15T00:00:00.000Z',
      floor: 2
    };
    const cachedReply: Reply = {
      ...currentReply,
      author: 'cached',
      contentHtml: '<p>cached</p>'
    };

    const local = { source: 'nodeseek', topicId: '100', postNumber: 2 } as const;
    const otherTopic = { ...local, topicId: '200' };
    const cache = {
      [quotedPostReferenceKey(local)]: cachedReply,
      [quotedPostReferenceKey(otherTopic)]: { ...cachedReply, author: 'other' }
    };
    const read = (reference: Parameters<typeof replyForQuotedPost>[0]) =>
      replyForQuotedPost(reference, local.source, local.topicId, new Map([[2, currentReply]]), cache);

    expect(read(local)).toEqual(currentReply);
    expect(read(otherTopic)?.author).toBe('other');
    expect(read({ ...local, source: 'linuxdo' })).toBeUndefined();
    expect(read({ ...local, topicId: '300' })).toBeUndefined();
    expect(read({ ...local, postNumber: 3 })).toBeUndefined();
  });
});
