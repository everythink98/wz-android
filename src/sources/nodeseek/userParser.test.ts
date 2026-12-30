import { expect, it } from 'vitest';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { parseHtml } from '@/domain/forum/html';
import {
  parseNodeSeekCurrentUserRoot,
  parseNodeSeekUserDetails,
  parseNodeSeekUserReplies,
  parseNodeSeekUserTopics
} from './userParser';

it('preserves undated activity order and counts dropped records for diagnostics and pagination', () => {
  const user = parseNodeSeekUserDetails('42', { member_name: 'reader' });
  const rows = [
    { post_id: 1, title: 'unknown' },
    { post_id: 2, title: 'known', created_at: '2026-12-11T00:00:00Z', floor_id: 9 },
    { post_id: 3, title: 'undated', created_at: 'unknown', floor_id: 1 },
    { post_id: 4, title: 'same time', created_at: '2026-12-11T00:00:00Z', floor_id: 2 },
    { post_id: 5 },
    ...Array(10).fill(null)
  ];
  const topics = parseNodeSeekUserTopics(user, rows, 1);
  const replies = parseNodeSeekUserReplies(user, rows, 1);

  expect(topics.items?.map((topic) => topic.id)).toEqual(['2', '4', '1', '3']);
  expect(replies.items?.map((reply) => reply.topicId)).toEqual(['1', '2', '3', '4']);
  expect([topics.nextCursor, replies.nextCursor]).toEqual(['2', '2']);
  expect(sourceDiagnosticSummary(replies)).toMatchObject({
    candidateCount: 15,
    validCount: 4,
    droppedCount: 11,
    missingFloorCount: 2
  });
});

it('keeps explicit zero views even when the fallback is stale', () => {
  const profile = parseNodeSeekUserDetails('42', { member_name: 'reader' });
  const result = parseNodeSeekUserTopics(
    profile,
    [
      { id: 1, title: 'a', views: 0 },
      { id: 2, title: 'b', views: 0, viewCount: 7 }
    ],
    1
  );
  expect(result.items.map((topic) => topic.viewCount)).toEqual([0, 0]);
});

it('counts malformed structured floors as missing without losing the activities', () => {
  const profile = parseNodeSeekUserDetails('42', { member_name: 'reader' });
  const rows = [-2, 2.5, 'x2', '2', '9007199254740993'].map((floor_id, index) => ({
    title: 'row',
    post_id: index + 1,
    floor_id
  }));
  const result = parseNodeSeekUserReplies(profile, rows, 1);
  expect(result.items.map((item) => item.floor)).toEqual([undefined, undefined, undefined, 2, undefined]);
  expect(sourceDiagnosticSummary(result)).toMatchObject({ missingFloorCount: 4 });
});

it('uses one explicit settings profile when the text UID has no matching link', () => {
  const root = parseHtml('<p>UID:7</p><a class="Username" href="/space/8"><img src="/avatar/8.png">alice</a>');
  expect(parseNodeSeekCurrentUserRoot(root, { allowUidText: true })).toMatchObject({
    id: '8',
    username: 'alice',
    avatar: 'https://www.nodeseek.com/avatar/8.png',
    url: 'https://www.nodeseek.com/space/8'
  });
});
