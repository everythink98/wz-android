import { preparedReply } from '../../../../tests/helpers/preparedReply';
import { describe, expect, it } from 'vitest';
import { parseHtml } from '@/domain/forum/html';
import type { TopicDetail } from '@/domain/forum/models';
import { prepareForumContentHtml } from '@/domain/forum/topicContentSplit';
import {
  buildAcceptedAnswerContentItems as buildAcceptedAnswerContentItemsFromPlan,
  buildAcceptedAnswerPresentation,
  buildTopicOpeningContent as buildTopicOpeningContentFromPlan,
  buildTopicQuotedPostContentItems as buildTopicQuotedPostContentItemsFromPlan
} from './topicOpeningPresentation';
import { createTestReply } from '../../../../tests/helpers/topicFixtures';

function buildTopicOpeningContent(topic: Parameters<typeof buildTopicOpeningContentFromPlan>[0]) {
  return buildTopicOpeningContentFromPlan(
    topic
      ? {
          ...topic,
          preparedContent: prepareForumContentHtml(topic.contentHtml, {
            polls: topic.polls,
            role: 'opening',
            source: topic.source,
            topicId: topic.id
          })
        }
      : null
  );
}

function buildTopicQuotedPostContentItems(options: Parameters<typeof buildTopicQuotedPostContentItemsFromPlan>[0]) {
  return buildTopicQuotedPostContentItemsFromPlan({
    ...options,
    reply: preparedReply(options.reply, options.source)
  });
}

function buildAcceptedAnswerContentItems(options: Parameters<typeof buildAcceptedAnswerContentItemsFromPlan>[0]) {
  return buildAcceptedAnswerContentItemsFromPlan({
    ...options,
    reply: preparedReply(options.reply, options.source)
  });
}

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

const terminalReportHtml =
  '<forum-terminal-report>' +
  '<forum-terminal-tab title="Overview"><div class="forum-terminal-code">overview result</div></forum-terminal-tab>' +
  '<forum-terminal-tab title="Benchmark"><div class="forum-terminal-code">benchmark result</div></forum-terminal-tab>' +
  '</forum-terminal-report>';

function maxElementDepth(html: string) {
  const body = parseHtml(`<body>${html}</body>`).querySelector('body');
  type TestNode = { childNodes?: TestNode[]; rawTagName?: unknown; tagName?: unknown };
  const pending = (body?.childNodes || []).map((node) => ({ depth: 1, node: node as TestNode }));
  let maxDepth = 0;
  while (pending.length) {
    const current = pending.pop()!;
    const tagName = String(current.node.rawTagName || current.node.tagName || '');
    const nextDepth = tagName ? current.depth + 1 : current.depth;
    if (tagName) maxDepth = Math.max(maxDepth, current.depth);
    (current.node.childNodes || []).forEach((node) => pending.push({ depth: nextDepth, node }));
  }
  return maxDepth;
}

describe('topic opening presentation', () => {
  it('rejects non-empty opening content without a gateway content plan', () => {
    expect(() => buildTopicOpeningContentFromPlan(topic)).toThrow('论坛内容缺少匹配的预编译计划');
  });

  it('preserves terminal rows in opening, complete quote, and accepted preview/full consumers', () => {
    const opening = buildTopicOpeningContent({ ...topic, contentHtml: terminalReportHtml });
    const reply = { author: 'bob', contentHtml: terminalReportHtml, createdAt: '2026-08-01T00:01:00.000Z', floor: 2 };
    const quote = buildTopicQuotedPostContentItems({ instanceKey: 'quote-1', reply, source: 'linuxdo' });
    const accepted = buildAcceptedAnswerContentItems({ floor: 2, reply, source: 'linuxdo' });
    const rowTypes = (items: typeof quote) =>
      items.flatMap((item) => (item.type === 'content' ? [item.row.type] : [item.type]));

    expect(rowTypes(opening.contentItems)).toEqual(['terminalReportHeader', 'codeBlock', 'codeBlock']);
    expect(rowTypes(quote)).toEqual(['terminalReportHeader', 'codeBlock', 'codeBlock']);
    expect(rowTypes(accepted.fullItems)).toEqual(['terminalReportHeader', 'codeBlock', 'codeBlock']);
    expect(rowTypes(accepted.previewItems)).toEqual(['terminalReportHeader', 'codeBlock', 'codeBlock']);
    expect(accepted.previewItems.slice(1)).toMatchObject([
      { type: 'content', row: { text: 'overview result' } },
      { type: 'content', row: { text: 'benchmark result' } }
    ]);
  });

  it('keeps an element referrer policy on a native opening video', () => {
    const result = buildTopicOpeningContent({
      ...topic,
      contentHtml:
        '<forum-video src="https://media.example/video.mp4" poster="https://media.example/poster.webp" referrerpolicy="no-referrer"></forum-video>'
    });

    expect(result.contentItems).toEqual([
      expect.objectContaining({
        type: 'content',
        row: expect.objectContaining({
          poster: 'https://media.example/poster.webp',
          referrerPolicy: 'no-referrer',
          src: 'https://media.example/video.mp4',
          type: 'video'
        })
      })
    ]);
  });

  it('lifts nested opening-post quotes into ordered typed parent rows', () => {
    const result = buildTopicOpeningContent({
      ...topic,
      contentHtml:
        '<section><p>before</p><div><aside class="quote" data-post="8" data-topic="77" data-username="bob"><div class="title">bob:</div><blockquote>preview</blockquote></aside></div><p>after</p></section>'
    });

    expect(result.contentItems.map((item) => item.type)).toEqual(['content', 'quoteSummary', 'content']);
    expect(result.contentItems[0]).toMatchObject({
      type: 'content',
      row: expect.objectContaining({ type: 'richText' })
    });
    expect(result.contentItems[1]).toMatchObject({
      type: 'quoteSummary',
      instanceKey: 'topic:42:linuxdo:77:8',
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

  it('keeps two excerpts of the same floor independently expandable in the opening', () => {
    const quote = (text: string) =>
      `<aside class="quote" data-topic="77" data-post="8"><blockquote>${text}</blockquote></aside>`;
    const result = buildTopicOpeningContent({
      ...topic,
      contentHtml: quote('First') + '<p>Between</p>' + quote('Second')
    });
    const quotes = result.contentItems.filter((row) => row.type === 'quoteSummary');
    expect(quotes.map((row) => row.quote.preview)).toEqual(['First', 'Second']);
    expect(quotes[0].quote.reference).toEqual(quotes[1].quote.reference);
    expect(quotes[0].instanceKey).not.toBe(quotes[1].instanceKey);
  });

  it('projects compiler fail-closed rows for over-deep opening quote candidates', () => {
    const contentHtml = `${'<aside>'.repeat(1_000)}body${'</aside>'.repeat(1_000)}`;

    const result = buildTopicOpeningContent({ ...topic, contentHtml });
    const contentRows = result.contentItems.filter((item) => item.type === 'content');

    expect(result.contentItems.every((item) => item.type === 'content')).toBe(true);
    expect(contentRows.length).toBeGreaterThan(0);
    expect(contentRows.every((item) => 'html' in item.row && item.row.html.length <= 16_384)).toBe(true);
    expect(contentRows.every((item) => 'html' in item.row && maxElementDepth(item.row.html) <= 64)).toBe(true);
  });

  it('plans a giant expanded topic quote as bounded parent-list content rows', () => {
    const quotedReply = createTestReply(
      8,
      'bob',
      `<p>${Array.from({ length: 2000 }, (_, index) => `<img src="https://img.example.com/quote-${index}.jpg">`).join(
        ''
      )}</p>`,
      { createdAt: '2026-08-01T00:01:00.000Z' }
    );

    const items = buildTopicQuotedPostContentItems({
      instanceKey: 'topic:42:linuxdo:77:8',
      reply: quotedReply,
      source: 'linuxdo'
    });

    expect(items).toHaveLength(500);
    expect(items.every((item) => item.type === 'content')).toBe(true);
  });

  it('exposes one bounded accepted-answer preview row before the full plan', () => {
    const accepted = createTestReply(
      2,
      'bob',
      `<p>${Array.from(
        { length: 2000 },
        (_, index) => `<img src="https://img.example.com/accepted-${index}.jpg">`
      ).join('')}</p>`,
      { createdAt: '2026-08-01T00:01:00.000Z' }
    );

    const content = buildAcceptedAnswerContentItems({ floor: 2, reply: accepted, source: 'linuxdo' });
    const repeated = buildAcceptedAnswerContentItems({ floor: 2, reply: accepted, source: 'linuxdo' });

    expect(content.fullItems).toHaveLength(500);
    expect(content.previewItems).toEqual(content.fullItems.slice(0, 1));
    expect(repeated.fullItems).toBe(content.fullItems);
  });

  it('projects a giant nested image paragraph as bounded parent-list rows', () => {
    const contentHtml = `<p>${Array.from(
      { length: 2000 },
      (_, index) => `<img src="https://img.example.com/${index}.jpg">`
    ).join('')}</p>`;
    const result = buildTopicOpeningContent({ ...topic, contentHtml });

    expect(result.contentItems).toHaveLength(500);
    expect(result.contentItems.every((item) => item.type === 'content')).toBe(true);
    expect(result.contentItems.map((item) => (item.type === 'content' ? item.row.networkMediaCount : 0))).toEqual(
      Array.from({ length: 500 }, () => 4)
    );
    expect(
      result.contentItems.flatMap((item) =>
        item.type === 'content' && 'html' in item.row ? item.row.html.match(/<(?:img|forum-inline-image)\b/g) || [] : []
      ).length
    ).toBe(2000);
  });

  it('projects opening content with a paged accepted answer', () => {
    const accepted = createTestReply(2, 'bob', '<p>answer</p>', { createdAt: '2026-08-01T00:01:00.000Z' });
    const content = buildTopicOpeningContent(topic);
    const acceptedAnswer = buildAcceptedAnswerPresentation({
      loadedQuotedReplies: { 'linuxdo:42:2': accepted },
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
    const content = buildTopicOpeningContent(restrictedTopic);
    const acceptedAnswer = buildAcceptedAnswerPresentation({
      loadedQuotedReplies: {},
      showsAccessNotice: content.showsAccessNotice,
      sourceReplies: [],
      topic: restrictedTopic
    });

    expect(content.contentItems).toEqual([
      { type: 'accessNotice', key: 'topic-access-notice', label: '需权限', detail: '暂无权限查看此内容' }
    ]);
    expect(acceptedAnswer).toBeNull();
  });
});
