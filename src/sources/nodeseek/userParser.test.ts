import { expect, it } from 'vitest';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { parseNodeSeekUserDetails, parseNodeSeekUserReplies, parseNodeSeekUserTopics } from './userParser';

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

  expect(topics.topics?.map((topic) => topic.id)).toEqual(['2', '4', '1', '3']);
  expect(replies.replies?.map((reply) => reply.topicId)).toEqual(['1', '2', '3', '4']);
  expect([topics.nextTopicsCursor, replies.nextRepliesCursor]).toEqual(['2', '2']);
  expect(sourceDiagnosticSummary(replies)).toMatchObject({
    candidateCount: 15,
    validCount: 4,
    droppedCount: 11,
    missingFloorCount: 2
  });
});
