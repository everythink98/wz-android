import { describe, expect, it } from 'vitest';
import type { Reply } from '@/domain/forum/models';
import { prepareReplyContent } from '@/domain/forum/topicContentSplit';
import { buildAcceptedAnswerContentItems } from './topicOpeningPresentation';
import {
  projectTopicListItems,
  topicListReadingNeedsDisplayedMedia,
  topicListReadingRevision,
  unresolvedLinuxDoAuthorReferences,
  type TopicListItem
} from './topicListModel';
import { createTestReply } from '../../../../tests/helpers/topicFixtures';

const selectionToken = '{"owners":[],"prefix":[],"version":1}';

function contentRow(networkMediaCount = 0) {
  return {
    ancestorFrames: [],
    keySuffix: 'node-0:0',
    networkMediaCount,
    part: 'only' as const,
    segmentIndex: 0,
    selectionToken,
    semanticId: 'node-0'
  };
}

const reply: Reply = createTestReply(2, 'alice', '<p>reply</p>', { createdAt: '2026-08-09T00:00:00.000Z' });

function acceptedAnswerItem(
  html: string,
  preview = false,
  polls?: Reply['polls']
): Extract<TopicListItem, { type: 'topicAcceptedAnswer' }> {
  return {
    type: 'topicAcceptedAnswer',
    key: 'accepted-answer',
    readingFloor: 2,
    content: buildAcceptedAnswerContentItems({
      floor: 2,
      reply: prepareReplyContent({ ...reply, contentHtml: html, polls }, 'linuxdo', 'accepted-answer'),
      source: 'linuxdo'
    }).fullItems,
    preview
  };
}

describe('topic list model', () => {
  it('only looks up authors for quotes visible in the expanded answer', () => {
    const item = acceptedAnswerItem('<p>accepted</p>');
    const references = [3, 4, 5, 6].map((postNumber) => ({ source: 'linuxdo' as const, topicId: '12', postNumber }));
    expect(unresolvedLinuxDoAuthorReferences(item, '12')).toEqual([]);
    for (const length of [3, 4]) {
      const quotedPosts = references.slice(0, length).map((reference) => ({ reference }));
      expect(unresolvedLinuxDoAuthorReferences(item, '12', { ...reply, quotedPosts })).toEqual(references.slice(0, 3));
    }
  });

  it('includes every accepted-answer renderer in its reading revision', () => {
    const html =
      '<p>first</p>' +
      Array.from({ length: 5 }, (_, index) => `<p><img src="https://img.example/${index}.jpg"></p>`).join('') +
      '<p>last</p>';
    const first = acceptedAnswerItem(html);
    const changed = acceptedAnswerItem(html.replace('<p>last</p>', '<p>changed</p>'));
    expect(first.content.length).toBeGreaterThan(1);
    expect(first.content[0]).toEqual(changed.content[0]);
    expect(topicListReadingRevision(first)).toEqual(expect.any(String));
    expect(topicListReadingRevision(first)).toBe(topicListReadingRevision(acceptedAnswerItem(html)));
    expect(topicListReadingRevision(first)).not.toBe(topicListReadingRevision(changed));
    expect(topicListReadingRevision({ ...first, content: [] })).toBeUndefined();
  });

  it('invalidates a saved offset when the image changes shape even if its label is unchanged', () => {
    const portrait = acceptedAnswerItem(
      '<p><img width="400" height="800" src="https://img.example/a.jpg" alt="图"></p>'
    );
    const wide = acceptedAnswerItem('<p><img width="800" height="400" src="https://img.example/a.jpg" alt="图"></p>');
    expect(topicListReadingRevision(portrait)).not.toBe(topicListReadingRevision(wide));
  });

  it('waits for displayed media when all accepted-answer body renderers are media only', () => {
    const media = acceptedAnswerItem(
      '<p><img src="https://img.example/1.jpg"></p><p><img src="https://img.example/2.jpg"></p>'
    );
    expect(topicListReadingNeedsDisplayedMedia(media)).toBe(true);
    expect(
      topicListReadingNeedsDisplayedMedia(acceptedAnswerItem('<p>answer</p><img src="https://img.example/1.jpg">'))
    ).toBe(false);
    expect(topicListReadingNeedsDisplayedMedia({ ...media, content: [] })).toBe(false);
  });

  it('aggregates only planned parent rows and opaque media counts', () => {
    const items: TopicListItem[] = [
      {
        type: 'topicContent',
        key: 'opening-1',
        content: {
          type: 'content',
          key: 'content-1',
          row: {
            type: 'richText',
            ...contentRow(4),
            html: '<p><img src="https://secret.example/1.jpg"></p>'
          }
        }
      },
      { type: 'replyStart', key: 'reply-start', reply, replyFloor: 2 },
      {
        type: 'replyContent',
        key: 'reply-content',
        reply,
        replyFloor: 2,
        content: {
          type: 'richText',
          ...contentRow(1),
          html: '<img src="https://secret.example/2.jpg">'
        },
        first: true,
        last: true
      },
      {
        type: 'replySignatureContent',
        key: 'reply-signature',
        reply,
        replyFloor: 2,
        content: {
          type: 'richText',
          ...contentRow(1),
          html: '<img src="https://secret.example/3.jpg">'
        },
        first: true,
        last: true
      },
      { type: 'topicPostlude', key: 'postlude' }
    ];

    const projection = projectTopicListItems(items, () => true);
    expect(projection.mediaPlanStats).toEqual({ networkMediaCount: 6, plannedRowCount: 3 });
    expect(JSON.stringify(projection.mediaPlanStats)).not.toContain('secret.example');
    expect(projection.items).toEqual(items);
    expect(projection.selectionItems).toEqual([{ documentId: 'opening', rowKey: 'opening-1', selectionToken }]);
    const hiddenOpening = projectTopicListItems(items, (item) => item.key !== 'opening-1');
    expect(hiddenOpening.mediaPlanStats).toEqual({ networkMediaCount: 2, plannedRowCount: 2 });
    expect(hiddenOpening.selectionItems).toEqual([]);
    expect(hiddenOpening.items.map((item) => item.key)).toEqual([
      'reply-start',
      'reply-content',
      'reply-signature',
      'postlude'
    ]);
  });
});
