import { describe, expect, it } from 'vitest';
import type { ForumNotification } from '@/domain/notifications/models';
import {
  createNotificationPageProjection,
  notificationAccessibilityLabel,
  notificationTitleText
} from './notificationPresentation';
import { informationNotification } from '../../../tests/helpers/notificationFixtures';

function item(id: string, createdAt: string | null, unread = true): ForumNotification {
  return informationNotification({
    source: 'nodeseek',
    id,
    actor: { name: '张三' },
    title: '回复了你的主题',
    createdAt,
    unread
  });
}

const page = (...items: ForumNotification[]) => ({ items, errors: {}, hasMore: true, nextPage: {} });

describe('notification presentation', () => {
  it('interleaves older pages without changing previously returned rows or reversing ties', () => {
    const project = createNotificationPageProjection();
    const first = page(item('a', '2026-08-04'), item('b', '2026-08-02'), item('unknown', null));
    const visible = project([first]);
    const second = page(item('c', '2026-08-03'), item('d', '2026-08-02'), item('e', '2026-08-01'));
    expect(project([first, second]).map((row) => row.id)).toEqual(['a', 'c', 'b', 'd', 'e', 'unknown']);
    expect(visible).toEqual(first.items);
  });

  it('orders equal timestamps stably without rereading dates in every comparison', () => {
    let reads = 0;
    const items = Array.from({ length: 100 }, (_, index) => ({
      ...item(String(index), null),
      get createdAt() {
        reads++;
        return index % 2 ? '2026-08-01T00:00:00Z' : '2026-08-02T00:00:00Z';
      }
    }));
    const result = createNotificationPageProjection()([
      page(item('unknown', null), ...items, item('unparseable', 'invalid'))
    ]);
    const group = (start: number) => Array.from({ length: 50 }, (_, offset) => String(start + 2 * offset));
    expect(result.map(({ id }) => id)).toEqual([...group(0), ...group(1), 'unknown', 'unparseable']);
    expect(reads).toBeLessThanOrEqual(2 * items.length);
  });

  it('uses link labels in a NodeSeek private message summary', () => {
    const message: ForumNotification = {
      ...item('message', null),
      kind: 'private-message',
      title: '张三',
      preview:
        '您的帖子『[标题 (一)](https://www.nodeseek.com/post-1-1)』被用户 [李四](https://www.nodeseek.com/space/2) 星辰点赞'
    };
    const summary = '您的帖子『标题 (一)』被用户 李四 星辰点赞';
    expect(notificationTitleText(message)).toBe(summary);
    expect(notificationAccessibilityLabel(message)).toBe('NodeSeek，未读，张三，发来了私信，' + summary);
  });
});
