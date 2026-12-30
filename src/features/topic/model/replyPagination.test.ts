import { describe, expect, it } from 'vitest';
import type { Reply, TopicDetail } from '@/domain/forum/models';
import { replyKey } from '@/domain/forum/feed';
import {
  firstReplyData,
  nextReplyPage,
  previousReplyPage,
  mergedReplyPages,
  replyCursor,
  replaceReplyPage,
  topicHasCompleteReplies,
  type ReplyPage
} from './replyPagination';
import { createTestTopic, createTestReply } from '../../../../tests/helpers/topicFixtures';

describe('topic query pagination', () => {
  it('keeps distinct floorless replies that share an author, timestamp and long prefix', () => {
    const base = { author: 'alice', createdAt: '2026-12-10T01:30:00Z' };
    const prefix = '<blockquote>' + 'shared quotation '.repeat(10) + '</blockquote>';
    const first = { ...base, contentHtml: prefix + 'first' };
    const second = { ...base, contentHtml: prefix + 'second' };
    const page: ReplyPage = {
      items: [first, second, { ...first }],
      position: { kind: 'start' },
      currentPage: 1,
      currentOffset: null,
      hasMore: false,
      nextPage: null
    };
    expect(mergedReplyPages({ pages: [page] })).toEqual([first, second]);
  });

  it('skips the current and loaded reply windows in either direction, including within a page', () => {
    const current = { currentPage: 2, currentOffset: 20 };
    const loaded = [{ currentPage: 1, currentOffset: 0 }];
    const next = (nextPage: number, nextOffset: number) =>
      nextReplyPage({ ...current, hasMore: true, nextPage, nextOffset }, loaded);
    const previous = (previousPage: number, previousOffset: number) =>
      previousReplyPage({ ...current, previousPage, previousOffset }, loaded);
    for (const cursor of [next, previous]) {
      expect(cursor(2, 20)).toBeUndefined();
      expect(cursor(1, 0)).toBeUndefined();
    }
    expect(next(3, 40)).toEqual({ kind: 'cursor', page: 3, offset: 40 });
    expect(previous(1, 10)).toEqual({ kind: 'cursor', page: 1, offset: 10 });
  });

  it('can reach the former newest page when the next reply creates another page', () => {
    const page = (n: number): ReplyPage => ({
      position: n === 3 ? replyCursor(n, null) : { kind: 'start' },
      currentPage: n,
      currentOffset: null,
      items: [],
      hasMore: true,
      nextPage: n - 1
    });
    const updated = replaceReplyPage({ pages: [page(4), page(3)] }, { kind: 'start' }, page(5));
    expect(nextReplyPage(updated.pages.at(-1)!, updated.pages)).toMatchObject({ page: 4 });
  });

  it('can load the shifted second page when Yaohuo lists the newest replies on page one', () => {
    const first: ReplyPage = {
      position: { kind: 'start' },
      currentPage: 1,
      currentOffset: null,
      items: [],
      hasMore: true,
      nextPage: 2
    };
    const second = { ...first, position: replyCursor(2, null), currentPage: 2, nextPage: 3 };
    const window = replaceReplyPage(
      { pages: [first, second] },
      { kind: 'cursor', page: 1, offset: null },
      { ...first },
      true
    );
    expect(nextReplyPage(window.pages.at(-1)!, window.pages)?.page).toBe(2);
  });

  it('requires explicit completeness before enabling full-collection behavior', () => {
    const detail: TopicDetail = {
      ...createTestTopic('v2ex', '1', {
        title: 'Partial replies',
        createdAt: '2026-08-10T00:00:00.000Z',
        replyCount: 1
      }),
      contentHtml: '<p>body</p>',
      replies: [createTestReply(1, 'bob', '<p>reply</p>', { commentId: 101 })],
      replyHasMore: false
    };

    for (const replyCompleteness of [undefined, 'partial'] as const) {
      const candidate = { ...detail, replyCompleteness };
      expect(topicHasCompleteReplies(candidate)).toBe(false);
      expect(firstReplyData(candidate, 'oldest')?.pages[0].items).toHaveLength(1);
      expect(firstReplyData(candidate, 'newest')).toBeUndefined();
    }

    const complete = { ...detail, replyCompleteness: 'complete' as const };
    expect(topicHasCompleteReplies(complete)).toBe(true);
    expect(firstReplyData(complete, 'newest')?.pages[0].items).toHaveLength(1);
    const empty = { ...complete, replies: [], replyCount: 0 };
    expect(firstReplyData(empty, 'newest')?.pages[0].items).toEqual([]);
    expect(firstReplyData({ ...empty, replyCount: undefined }, 'newest')).toBeUndefined();
  });

  it('preserves every adapter-approved row when pages share a generic reply key', () => {
    const first: Reply = createTestReply(7, 'first-source-row', '<p>first</p>', {
      createdAt: '2026-08-10T00:00:00.000Z'
    });
    const second: Reply = createTestReply(7, 'second-source-row', '<p>second</p>', {
      createdAt: '2026-08-10T00:01:00.000Z'
    });
    const page = (items: Reply[], currentPage: number): ReplyPage => ({
      items,
      position: replyCursor(currentPage, (currentPage - 1) * 10),
      completeness: 'partial',
      hasMore: false,
      nextPage: null,
      currentPage,
      currentOffset: (currentPage - 1) * 10
    });

    const merged = mergedReplyPages({
      pages: [page([first], 1), page([second], 2)]
    });
    expect(merged).toEqual([first, second]);
    expect(new Set(merged.map(replyKey)).size).toBe(2);
  });

  it.each(['prepend', 'append'] as const)(
    'shows overlapping reply windows once after %s without changing cursors',
    (direction) => {
      const reply = (floor: number): Reply => ({
        author: `author-${floor}`,
        authorId: `${floor}`,
        floor,
        createdAt: '2026-09-14T00:00:00Z',
        contentHtml: `<p>reply ${floor}</p>`
      });
      const page = (floors: number[], currentPage: number): ReplyPage => ({
        items: floors.map(reply),
        position: replyCursor(currentPage, null),
        completeness: 'complete',
        currentPage,
        currentOffset: null,
        hasMore: true,
        nextPage: currentPage + 1
      });
      const older = page(direction === 'prepend' ? [2, 3, 4] : [4, 3, 2], 2);
      const newer = page(direction === 'prepend' ? [4, 5, 6] : [6, 5, 4], 1);
      const data = { pages: direction === 'prepend' ? [older, newer] : [newer, older] };
      const merged = mergedReplyPages(data);
      expect(merged.map((reply) => reply.floor)).toEqual(direction === 'prepend' ? [2, 3, 4, 5, 6] : [6, 5, 4, 3, 2]);
      expect(new Set(merged.map(replyKey)).size).toBe(merged.length);
      expect(data.pages.map((page) => page.items.length)).toEqual([3, 3]);
      expect(data.pages.map((page) => page.nextPage)).toEqual(direction === 'prepend' ? [3, 2] : [2, 3]);
    }
  );
});
