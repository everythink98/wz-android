import { quotedPostReferenceKey, topicQuotedPostInstanceKey } from '@/domain/forum/quotedPosts';
import { describe, expect, it } from 'vitest';
import { parseHtml } from '@/domain/forum/html';
import type { TopicDetail, Reply } from '@/domain/forum/models';
import { prepareForumContentHtml, prepareReplyContent } from '@/domain/forum/topicContentSplit';
import {
  buildAcceptedAnswerContentItems,
  buildAcceptedAnswerPresentation,
  buildTopicOpeningContent,
  buildTopicQuotedPostContentItems
} from './topicOpeningPresentation';
import { createTestReply } from '../../../../tests/helpers/topicFixtures';

const topic: TopicDetail = {
  source: 'linuxdo',
  id: '42',
  title: 'Topic',
  author: 'alice',
  url: 'https://linux.do/t/topic/42',
  createdAt: '2026-08-01T00:00:00.000Z',
  replyCount: 1,
  contentHtml: '<p>body</p>',
  replies: [],
  acceptedAnswerFloor: 2
};

function openingContent(contentHtml: string, detail = topic) {
  const preparedContent = prepareForumContentHtml(contentHtml, {
    polls: detail.polls,
    role: 'opening',
    source: detail.source,
    topicId: detail.id
  });
  return buildTopicOpeningContent({ ...detail, contentHtml, preparedContent });
}

function acceptedContent(reply: Reply) {
  return buildAcceptedAnswerContentItems({
    floor: 2,
    reply: prepareReplyContent(reply, 'linuxdo', 'accepted-answer'),
    source: 'linuxdo'
  });
}

const terminalReportHtml =
  '<forum-terminal-report>' +
  '<forum-terminal-tab title="Overview"><div class="forum-terminal-code">overview result</div></forum-terminal-tab>' +
  '<forum-terminal-tab title="Benchmark"><div class="forum-terminal-code">benchmark result</div></forum-terminal-tab>' +
  '</forum-terminal-report>';

describe('topic opening presentation', () => {
  it('preserves terminal rows in opening, complete quote, and accepted preview/full consumers', () => {
    const opening = openingContent(terminalReportHtml);
    const reply = { author: 'bob', contentHtml: terminalReportHtml, createdAt: '2026-08-01T00:01:00.000Z', floor: 2 };
    const quote = buildTopicQuotedPostContentItems({
      instanceKey: 'quote-1',
      reply: prepareReplyContent(reply, 'linuxdo'),
      source: 'linuxdo'
    });
    const accepted = acceptedContent(reply);
    const rowTypes = (items: typeof quote) =>
      items.flatMap((item) => (item.type === 'content' ? [item.row.type] : [item.type]));

    for (const rows of [opening.contentItems, quote, accepted.fullItems, accepted.previewItems]) {
      expect(rowTypes(rows)).toEqual(['terminalReportHeader', 'codeBlock', 'codeBlock']);
    }
    expect(accepted.previewItems.slice(1)).toMatchObject([
      { type: 'content', row: { text: 'overview result' } },
      { type: 'content', row: { text: 'benchmark result' } }
    ]);
  });

  it('lifts nested opening-post quotes into ordered typed parent rows', () => {
    const result = openingContent(
      '<section><p>before</p><div><aside class="quote" data-post="8" data-topic="77" data-username="bob"><div class="title">bob:</div><blockquote>preview</blockquote></aside></div><p>after</p></section>'
    );

    expect(result.contentItems.map((item) => item.type)).toEqual(['content', 'quoteSummary', 'content']);
    expect(result.contentItems[0]).toMatchObject({
      type: 'content',
      row: expect.objectContaining({ type: 'richText' })
    });
    expect(result.contentItems[1]).toMatchObject({
      type: 'quoteSummary',
      instanceKey: topicQuotedPostInstanceKey(topic.id, { source: 'linuxdo', topicId: '77', postNumber: 8 }),
      quote: {
        author: { label: 'bob', username: 'bob' },
        preview: 'preview',
        reference: { source: 'linuxdo', topicId: '77', postNumber: 8 }
      }
    });
    expect(result.contentItems[2]).toMatchObject({
      type: 'content',
      row: expect.objectContaining({ type: 'richText' })
    });
    const first = result.contentItems[0];
    const last = result.contentItems[2];
    if (first.type !== 'content' || last.type !== 'content') throw new Error('Expected split content rows');
    expect('html' in first.row ? parseHtml(first.row.html).text : '').toBe('before');
    expect('html' in last.row ? parseHtml(last.row.html).text : '').toBe('after');
    expect(first.row.semanticId).not.toBe(last.row.semanticId);
    expect(
      result.contentItems.some(
        (item) => item.type === 'content' && 'html' in item.row && item.row.html.includes('<aside')
      )
    ).toBe(false);
  });

  it('keeps images in order across opening, quote and answer rows, with one row in the preview', () => {
    const urls = Array.from({ length: 9 }, (_, index) => 'https://img.example.com/' + index + '.jpg');
    const html = '<p>' + urls.map((src) => `<img src="${src}">`).join('') + '</p>';
    const opening = openingContent(html);
    const quote = buildTopicQuotedPostContentItems({
      instanceKey: 'expanded',
      reply: prepareReplyContent(createTestReply(8, 'bob', html), 'linuxdo'),
      source: 'linuxdo'
    });
    const answer = acceptedContent(createTestReply(2, 'bob', html));
    for (const items of [opening.contentItems, quote, answer.fullItems]) {
      const images = items.flatMap((item) => {
        if (item.type !== 'content' || !('html' in item.row)) throw new Error('Missing media row');
        const { row } = item;
        const sources = parseHtml(row.html)
          .querySelectorAll('img, forum-inline-image')
          .map((image) => image.getAttribute('src'));
        expect(sources.length).toBeLessThanOrEqual(4);
        expect(row.networkMediaCount).toBe(sources.length);
        return sources;
      });
      expect(images).toEqual(urls);
    }
    expect(answer.previewItems).toEqual(answer.fullItems.slice(0, 1));
  });

  it('projects opening content with a paged accepted answer', () => {
    const accepted = createTestReply(2, 'bob', '<p>answer</p>', { createdAt: '2026-08-01T00:01:00.000Z' });
    const content = openingContent(topic.contentHtml);
    const acceptedAnswer = buildAcceptedAnswerPresentation({
      loadedQuotedReplies: {
        [quotedPostReferenceKey({ source: 'linuxdo', topicId: topic.id, postNumber: 2 })]: accepted
      },
      showsAccessNotice: content.showsAccessNotice,
      sourceReplies: [],
      topic
    });

    expect(content.contentItems).toEqual([
      expect.objectContaining({ type: 'content', row: expect.objectContaining({ html: '<p>body</p>' }) })
    ]);
    expect(acceptedAnswer).toMatchObject({ floor: 2, reply: accepted });
  });

  it('replaces restricted content with one access notice and suppresses answer loading', () => {
    const restrictedTopic = {
      ...topic,
      accessRequirement: { type: 'permission' as const, label: '需权限', detail: '暂无权限查看此内容' },
      contentHtml: '<p>暂无权限查看此内容</p>'
    };
    const content = openingContent(restrictedTopic.contentHtml, restrictedTopic);
    const acceptedAnswer = buildAcceptedAnswerPresentation({
      loadedQuotedReplies: {},
      showsAccessNotice: content.showsAccessNotice,
      sourceReplies: [],
      topic: restrictedTopic
    });

    expect(content.contentItems).toMatchObject([
      { type: 'accessNotice', label: '需权限', detail: '暂无权限查看此内容' }
    ]);
    expect(acceptedAnswer).toBeNull();
  });
});
