import { describe, expect, it, vi } from 'vitest';
import type { ForumNotification } from '@/domain/notifications/models';
import {
  createNotificationPageProjection,
  notificationAccessibilityLabel,
  notificationTitleText,
  notificationTimeText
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
  it('merges appended notifications with stable ties, then replaces duplicates and restarts after a refresh', () => {
    const project = createNotificationPageProjection();
    const time = '2026-08-01T00:00:00Z';
    const first = page(item('1', time), item('2', null));
    const second = page(item('3', time), item('4', null), item('5', '2026-08-02T00:00:00Z'));
    const old = project([first]);
    expect(project([first, second]).map(({ id }) => id)).toEqual(['5', '1', '3', '2', '4']);
    const replacement = item('2', time, false);
    expect(project([first, second, page(replacement)])[2]).toBe(replacement);
    expect(project([second]).map(({ id }) => id)).toEqual(['5', '3', '4']);
    expect(old).toEqual(first.items);
  });

  it('interleaves older pages without changing previously returned rows or reversing ties', () => {
    const project = createNotificationPageProjection();
    const first = page(item('a', '2026-08-04'), item('b', '2026-08-02'), item('unknown', null));
    const visible = project([first]);
    const second = page(item('c', '2026-08-03'), item('d', '2026-08-02'), item('e', '2026-08-01'));
    expect(project([first, second]).map((row) => row.id)).toEqual(['a', 'c', 'b', 'd', 'e', 'unknown']);
    expect(visible).toEqual(first.items);
  });

  it('sorts known times while preserving unknown-time arrival order', () => {
    const result = createNotificationPageProjection()([
      page(
        item('unknown-a', null),
        item('old', '2026-08-01T00:00:00Z'),
        item('unknown-b', null),
        item('new', '2026-08-03T00:00:00Z')
      )
    ]);

    expect(result.map(({ id }) => id)).toEqual(['new', 'old', 'unknown-a', 'unknown-b']);
  });

  it('parses each known timestamp once even when sorting many notifications', () => {
    const items = Array.from({ length: 100 }, (_, index) =>
      item(String(index), index % 2 ? '2026-08-01T00:00:00Z' : '2026-08-02T00:00:00Z')
    );
    const parse = vi.spyOn(Date, 'parse');
    try {
      const result = createNotificationPageProjection()([page(item('unknown', null), ...items)]);
      expect(parse).toHaveBeenCalledTimes(items.length);
      expect(result.slice(0, 3).map(({ id }) => id)).toEqual(['0', '2', '4']);
      expect(result.at(-1)?.id).toBe('unknown');
    } finally {
      parse.mockRestore();
    }
  });

  it('announces source, read state, actor, action and title', () => {
    expect(notificationAccessibilityLabel(item('1', null))).toBe('NodeSeek，未读，张三，回复了你，回复了你的主题');
  });

  it('shows a private-message preview instead of repeating its sender as the title', () => {
    const message: ForumNotification = {
      ...item('message', null),
      kind: 'private-message',
      title: '张三',
      preview: '收到，谢谢'
    };
    expect(notificationTitleText(message)).toBe('收到，谢谢');
    expect(notificationAccessibilityLabel(message)).toBe('NodeSeek，未读，张三，发来了私信，收到，谢谢');
    expect(notificationTitleText({ ...message, preview: undefined })).toBe('');
    expect(notificationTitleText({ ...message, title: '独立的会话主题' })).toBe('独立的会话主题');
  });

  it('retains the title of a chat notification when its target becomes a channel', () => {
    const chat: ForumNotification = {
      ...item('551', null),
      source: 'linuxdo',
      kind: 'chat',
      title: '讨论组',
      target: { type: 'chat-channel', channelId: '71' },
      remoteReadId: '551'
    };
    expect(notificationTitleText(chat)).toBe('讨论组');
    expect(notificationAccessibilityLabel(chat)).toContain('聊天室，讨论组');
    expect(notificationTitleText({ ...chat, id: 'chat-channel:71', remoteReadId: undefined })).toBe('');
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

  it('uses one explicit 24-hour timestamp for parsed and site fallback values', () => {
    const createdAt = new Date(2026, 7, 3, 9, 5).toISOString();

    expect(notificationTimeText(item('parsed', createdAt))).toBe('2026-08-03 09:05');
    expect(notificationTimeText({ ...item('fallback', null), displayTime: '2026/7/3 13:46' })).toBe('2026-07-03 13:46');
  });
});
