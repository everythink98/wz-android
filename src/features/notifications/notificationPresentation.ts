import { sourceCatalog } from '@/domain/forum/sourceCatalog';
import { formatDateTime } from '@/domain/forum/presentation';
import type { ForumNotification } from '@/domain/notifications/models';
import type { SourceErrorInfo } from '@/domain/forum/models';
import { notificationItemKey, type NotificationListPage } from './notificationPagination';
import { notificationReadAction } from './notificationReadBlocks';

const actionLabels = { verify: '去验证', login: '去登录', retry: '重试' } as const;

export function notificationErrorAction(error?: SourceErrorInfo) {
  return actionLabels[notificationReadAction(error)];
}

function orderNotifications(items: Iterable<ForumNotification>) {
  const known: { item: ForumNotification; time: number }[] = [];
  const unknown: ForumNotification[] = [];
  let validTimes = true;
  for (const item of items) {
    if (item.createdAt === null) unknown.push(item);
    else {
      const time = Date.parse(item.createdAt);
      if (!Number.isFinite(time)) validTimes = false;
      known.push({ item, time });
    }
  }
  known.sort((left, right) => right.time - left.time);
  return { known, unknown, validTimes };
}

export function sortNotifications(items: Iterable<ForumNotification>) {
  const { known, unknown } = orderNotifications(items);
  return known.map(({ item }) => item).concat(unknown);
}

export function createNotificationPageProjection() {
  let pages: readonly NotificationListPage[] = [];
  const unique = new Map<string, ForumNotification>();
  let sorted = orderNotifications([]);
  return (next: readonly NotificationListPage[]) => {
    if (!pages.every((page, i) => page === next[i])) {
      pages = [];
      unique.clear();
      sorted = orderNotifications([]);
    }
    const added: ForumNotification[] = [];
    let replaced = false;
    for (let i = pages.length; i < next.length; i++) {
      for (const item of next[i]!.items) {
        const key = notificationItemKey(item);
        if (unique.has(key)) replaced = true;
        unique.set(key, item);
        added.push(item);
      }
    }
    pages = next;
    // Map replacement keeps the first position but can change the date and all other fields.
    if (replaced || !sorted.validTimes) {
      sorted = orderNotifications(unique.values());
    } else {
      const incoming = orderNotifications(added);
      if (!incoming.validTimes) {
        sorted = orderNotifications(unique.values());
      } else if (
        !sorted.known.length ||
        !incoming.known.length ||
        sorted.known.at(-1)!.time >= incoming.known[0]!.time
      ) {
        sorted = {
          known: sorted.known.concat(incoming.known),
          unknown: sorted.unknown.concat(incoming.unknown),
          validTimes: true
        };
      } else {
        let j = 0;
        const known = [];
        for (const entry of sorted.known) {
          while (j < incoming.known.length && incoming.known[j]!.time > entry.time) known.push(incoming.known[j++]!);
          known.push(entry);
        }
        sorted = {
          known: known.concat(incoming.known.slice(j)),
          unknown: sorted.unknown.concat(incoming.unknown),
          validTimes: true
        };
      }
    }
    return sorted.known.map(({ item }) => item).concat(sorted.unknown);
  };
}

export function notificationAccessibilityLabel(item: ForumNotification, title = notificationTitleText(item)) {
  return [
    sourceCatalog[item.source].label,
    item.unread ? '未读' : '已读',
    item.actor.name,
    notificationActionText(item.kind, item.target),
    title
  ]
    .filter(Boolean)
    .join('，');
}

function summaryText(item: ForumNotification, text: string) {
  if (item.source !== 'nodeseek' || item.kind !== 'private-message' || !text.includes('](')) return text;
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- Share the lazy native draft parser only for linked messages.
  const { parser } = require('@lezer/markdown') as typeof import('@lezer/markdown');
  let output = '';
  let cursor = 0;
  parser.parse(text).iterate({
    enter(node) {
      if (node.name !== 'Link' || !node.node.getChild('URL')) return;
      const labelEnd = node.node.getChildren('LinkMark')[1];
      if (!labelEnd) return;
      output += text.slice(cursor, node.from) + text.slice(node.from + 1, labelEnd.from);
      cursor = node.to;
      return false;
    }
  });
  return output + text.slice(cursor);
}

export function notificationPreviewText(item: ForumNotification) {
  return summaryText(item, item.preview || '');
}

export function notificationTitleText(item: ForumNotification, preview = notificationPreviewText(item)) {
  if (item.target.type === 'chat-channel' && !item.remoteReadId) return '';
  return item.kind === 'private-message' && item.title.trim() === item.actor.name.trim()
    ? preview
    : summaryText(item, item.title);
}

export function notificationActionText(kind: ForumNotification['kind'], target?: ForumNotification['target']) {
  if (target?.type === 'chat-thread') return '发来讨论串消息';
  if (target?.type === 'chat-channel') {
    if (target.channelType === 'direct') return '私聊';
    return target.channelType === 'public' ? '频道' : '聊天室';
  }
  if (kind === 'mention') return '提到了你';
  if (kind === 'reply') return '回复了你';
  if (kind === 'private-message') return '发来了私信';
  if (kind === 'reaction') return '与你的内容有了互动';
  if (kind === 'system') return '发来系统消息';
  return '发来其他消息';
}

export function formatNotificationTime(value?: string | null) {
  if (!value) return '';
  const siteTime = value.trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})\s+(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (siteTime) {
    return `${siteTime[1]}-${siteTime[2]!.padStart(2, '0')}-${siteTime[3]!.padStart(2, '0')} ${siteTime[4]!.padStart(2, '0')}:${siteTime[5]}`;
  }
  return formatDateTime(value);
}

export function notificationTimeText(item: ForumNotification) {
  return formatNotificationTime(item.createdAt || item.displayTime) || '时间未知';
}
