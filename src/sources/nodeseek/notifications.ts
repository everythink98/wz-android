import { positiveInteger } from '@/domain/forum/numericValues';
import {
  NodeSeekNotificationSearchIncomplete,
  NodeSeekReplySearchIncomplete
} from '@/domain/forum/replySearchContinuation';
import type { Reply } from '@/domain/forum/models';
import { accessRequirementFromObject } from '@/domain/forum/accessRequirements';
import { absoluteUrl, isRecord, recordText as text, toIsoString } from '@/domain/forum/html';
import { notificationPageQuality } from '@/domain/notifications/notificationQuality';
import {
  annotateSourceDiagnosticSummary,
  mergeSourceDiagnosticSummaries
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import type {
  ForumNotification,
  NotificationCategory,
  NotificationDetail,
  NotificationMarkResult,
  NotificationPage,
  NotificationReplyResult
} from '@/domain/notifications/models';
import type {
  NotificationAdapter,
  NotificationAdapterAccess,
  NotificationListOptions
} from '@/sources/notificationAdapter';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { fetchWithTimeout } from '@/platform/network/request';
import { nodeSeekReplyReceipt } from '@/sources/replyReceipt';
import { isNodeSeekChallengeResponse, NODESEEK_BASE_URL, nodeSeekTopicUrl } from './protocol';
import { runNodeSeekAction } from './actionClient';
import { getNodeSeekReplies, getNodeSeekTopic } from './reader';
import { nodeSeekMarkdownToHtml } from './markdown';

type NodeSeekGroup = 'at-me' | 'reply-to-me' | 'message';

const nodeSeekNotificationCategories = [
  { id: 'all', label: '全部' },
  { id: 'mentions', label: '@我' },
  { id: 'replies', label: '回复主题' },
  { id: 'messages', label: '私信' }
] as const satisfies readonly NotificationCategory[];

const nodeSeekGroupByCategory: Record<string, NodeSeekGroup> = {
  mentions: 'at-me',
  replies: 'reply-to-me',
  messages: 'message'
};

const groupConfig = {
  'at-me': { kind: 'mention', listKey: ['atList', 'notifications', 'list', 'data'] },
  'reply-to-me': { kind: 'reply', listKey: ['replyList', 'notifications', 'list', 'data'] },
  message: {
    kind: 'private-message',
    listKey: ['msgArray', 'messageList', 'conversations', 'notifications', 'list', 'data']
  }
} as const;

const explicitKinds: Record<string, ForumNotification['kind']> = {
  mention: 'mention',
  'at-me': 'mention',
  atme: 'mention',
  reply: 'reply',
  'reply-to-me': 'reply',
  replytome: 'reply',
  message: 'private-message',
  'private-message': 'private-message',
  privatemessage: 'private-message',
  pm: 'private-message'
};

function bool(record: Record<string, unknown>, ...keys: string[]) {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string' && /^(?:true|false|0|1)$/i.test(value.trim())) {
      return /^(?:true|1)$/i.test(value.trim());
    }
  }
  return undefined;
}

function findRows(value: unknown, keys: readonly string[]): Record<string, unknown>[] | undefined {
  if (Array.isArray(value)) return value.every(isRecord) ? value : undefined;
  if (!isRecord(value)) return undefined;
  for (const key of keys) {
    if (!(key in value)) continue;
    const rows = findRows(value[key], keys);
    if (rows) return rows;
  }
  return undefined;
}

function count(value: unknown, ...keys: string[]): number | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of keys) {
    const raw = value[key];
    if (typeof raw !== 'number' && !(typeof raw === 'string' && /^\d+$/.test(raw.trim()))) continue;
    const number = Number(raw);
    if (Number.isSafeInteger(number) && number >= 0) return number;
  }
  for (const child of Object.values(value)) {
    const nested = count(child, ...keys);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function notificationResponseError(data: unknown) {
  if (!isRecord(data)) return '';
  // On the unread endpoint the same field carries a message count.
  const message = typeof data.message === 'string' ? data.message.trim() : '';
  if (message && !/^\d+$/.test(message)) return message;
  return (
    (Array.isArray(data.errors) &&
      data.errors.find((value): value is string => typeof value === 'string' && Boolean(value.trim()))) ||
    (typeof data.error === 'string' && data.error.trim()) ||
    ''
  );
}

async function fetchJson(path: string, options: NotificationAdapterAccess) {
  const response = await fetchWithTimeout(
    `${NODESEEK_BASE_URL}${path}`,
    withBrowserFetchIntent(
      {
        headers: {
          Accept: 'application/json, text/plain, */*',
          Referer: `${NODESEEK_BASE_URL}/notification`,
          'User-Agent': await resolveWebViewUserAgent(options.userAgent, options.signal),
          'X-Requested-With': 'XMLHttpRequest'
        }
      },
      { owner: 'account', priority: 'background' }
    ),
    options
  );
  const body = await response.text();
  if (isNodeSeekChallengeResponse(response, body, response.url || `${NODESEEK_BASE_URL}${path}`)) {
    throw Object.assign(new Error('NodeSeek 需要完成 Cloudflare 验证'), {
      source: 'nodeseek',
      reason: 'cloudflare'
    });
  }
  let data: unknown;
  let parsedJson = true;
  try {
    data = body ? JSON.parse(body) : {};
  } catch {
    parsedJson = false;
  }
  if (!response.ok) {
    const message = notificationResponseError(data);
    const ownUserRequest =
      path === '/api/notification/unread-count' ||
      /^\/api\/notification\/(?:at-me|reply-to-me|message)\/list$/.test(path);
    // A missing conversation counterpart must not invalidate the current account.
    if (response.status === 500 && ownUserRequest && message === 'USER NOT FOUND') {
      throw Object.assign(new Error('NodeSeek 登录状态需要重新确认，请重新检测登录'), {
        source: 'nodeseek',
        kind: 'login-required',
        reason: 'account-recheck-required',
        status: response.status
      });
    }
    const error = Object.assign(new Error(message || `NodeSeek 消息请求失败：HTTP ${response.status}`), {
      status: response.status
    });
    const conversationRefusal =
      /^\/api\/notification\/message\/with\/\d+$/.test(path) &&
      Boolean(message) &&
      accessRequirementFromObject(data)?.type !== 'login';
    if (response.status === 401 || (response.status === 403 && !conversationRefusal)) {
      Object.assign(error, { source: 'nodeseek', loginRequired: true });
    }
    throw error;
  }
  if (!parsedJson) throw new Error('NodeSeek 消息返回内容格式不正确');
  if (
    isRecord(data) &&
    (data.success === false ||
      data.error === true ||
      (typeof data.error === 'number' && data.error !== 0) ||
      (typeof data.error === 'string' && Boolean(data.error.trim())) ||
      (Array.isArray(data.errors) && data.errors.length > 0))
  ) {
    throw new Error(
      notificationResponseError(data) ||
        (path.startsWith('/api/notification/message/with/') ? 'NodeSeek 私信会话读取失败' : 'NodeSeek 消息请求失败')
    );
  }
  return data;
}

function privateReceiverUid(item: ForumNotification) {
  const id = item.target.type === 'private-conversation' ? item.target.conversationId : '';
  const uid = Number(id);
  if (!/^\d+$/.test(id) || !Number.isSafeInteger(uid) || uid <= 0) {
    throw new Error('NodeSeek 私信会话标识不正确');
  }
  return uid;
}

function stableFallbackId(...parts: string[]) {
  if (!parts.some(Boolean)) return '';
  const value = parts.join('\u001f');
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  }
  return `fallback:${(hash >>> 0).toString(36)}`;
}

function notificationKind(group: NodeSeekGroup, row: Record<string, unknown>) {
  const explicit = text(row, 'notification_type', 'notificationType', 'notification_kind');
  if (!explicit) return groupConfig[group].kind;
  return explicitKinds[explicit.toLowerCase().replace(/_/g, '-')] || 'other';
}

function privateMessageUnread(row: Record<string, unknown>, senderId: string, ownUserId: string) {
  if (!senderId) return undefined;
  if (senderId === ownUserId) return false;
  const viewed = bool(row, 'viewed', 'is_read', 'read');
  return viewed === undefined ? undefined : !viewed;
}

function rowNotification(group: NodeSeekGroup, row: Record<string, unknown>, ownUserId: string) {
  const rawId = text(row, 'id');
  const postId = text(row, 'post_id', 'postId', 'discussion_id');
  const senderId = text(row, 'sender_id', 'from', 'member_id', 'uid');
  const actorId =
    group === 'message'
      ? (senderId !== ownUserId && senderId) || text(row, 'receiver_id', 'to', 'target_id')
      : text(row, 'member_id', 'commenter_id', 'sender_id', 'uid', 'user_id');
  const createdValue = text(row, 'created_at', 'createdAt', 'time', 'sent_at', 'last_time');
  const preview = text(row, 'content', 'comment_content', 'excerpt', 'message', 'last_content');
  const floorValue = text(row, 'floor_id', 'floor', 'floorId');
  const commentId = text(row, 'comment_id', 'message_id');
  const maxMessageId =
    typeof row.max_id === 'number' && Number.isSafeInteger(row.max_id) && row.max_id > 0 ? String(row.max_id) : '';
  // A notification row is the mark-read destination, not an immutable delivery.
  // When a comment ID is missing, include the topic and floor in the display and detail identity.
  let deliveryId: string;
  if (group === 'message') deliveryId = rawId || maxMessageId || stableFallbackId(createdValue);
  else if (commentId) deliveryId = commentId;
  else if (rawId) deliveryId = ['row', rawId, postId, floorValue].map(encodeURIComponent).join(':');
  else deliveryId = floorValue || createdValue ? stableFallbackId(postId, floorValue, createdValue) : '';
  if (!deliveryId) return null;
  const createdAt = toIsoString(createdValue) || null;
  const actorName =
    group === 'message'
      ? senderId === ownUserId
        ? text(row, 'receiver_name', 'target_name', 'member_name', 'username', 'name') || 'NodeSeek 用户'
        : text(row, 'sender_name', 'member_name', 'username', 'name') || 'NodeSeek 用户'
      : text(row, 'commenter_name', 'username', 'sender_name', 'name') || 'NodeSeek 用户';
  const actorAvatar = absoluteUrl(
    text(row, 'avatar', 'avatar_url') || (actorId ? `/avatar/${encodeURIComponent(actorId)}.png` : ''),
    NODESEEK_BASE_URL
  );
  const title =
    group === 'message'
      ? actorName
      : text(row, 'post_title', 'discussion_title', 'title') || (group === 'at-me' ? '提到了你' : '回复了你');
  const floor = positiveInteger(floorValue);
  if ((group === 'message' && !actorId) || (group !== 'message' && !postId)) return null;
  const unread =
    group === 'message'
      ? privateMessageUnread(row, senderId, ownUserId)
      : !(bool(row, 'viewed', 'is_read', 'read') ?? false);
  const target =
    group === 'message'
      ? ({ type: 'private-conversation', conversationId: actorId } as const)
      : commentId && floorValue !== '0'
        ? ({
            type: 'topic-post',
            topicId: postId,
            ...(floor ? { postNumber: floor } : {}),
            postId: commentId,
            url: nodeSeekTopicUrl(postId)
          } as const)
        : floor
          ? ({ type: 'topic-post', topicId: postId, postNumber: floor, url: nodeSeekTopicUrl(postId) } as const)
          : ({ type: 'topic', topicId: postId, url: nodeSeekTopicUrl(postId) } as const);
  return {
    source: 'nodeseek',
    id: `${group}:${deliveryId}`,
    kind: notificationKind(group, row),
    actor: {
      ...(actorId ? { id: actorId } : {}),
      ...(actorAvatar ? { avatarUrl: actorAvatar } : {}),
      name: actorName
    },
    title,
    ...(preview ? { preview } : {}),
    createdAt,
    ...(!createdAt && createdValue ? { displayTime: createdValue } : {}),
    unread: unread === true,
    ...(unread === undefined && { readStatusUnknown: true as const }),
    target,
    remoteGroup: group,
    ...(rawId ? { remoteReadId: rawId } : {})
  } satisfies ForumNotification;
}

function sortKnownTimes<T extends { createdAt: string | null }>(items: T[], order: 'newest' | 'oldest') {
  if (items.length < 2) return items;
  return items
    .map((item, index) => ({
      item,
      index,
      time: item.createdAt ? Date.parse(item.createdAt) : Number.NEGATIVE_INFINITY
    }))
    .sort(
      (left, right) =>
        (order === 'newest' ? right.time - left.time : left.time - right.time) || left.index - right.index
    )
    .map(({ item }) => item);
}

export const nodeSeekNotificationAdapter = {
  async getCategories(_options: NotificationAdapterAccess) {
    return nodeSeekNotificationCategories;
  },

  async listPage(options: NotificationListOptions): Promise<NotificationPage> {
    const selectedGroup = options.categoryId ? nodeSeekGroupByCategory[options.categoryId] : undefined;
    if (options.categoryId && options.categoryId !== 'all' && !selectedGroup) {
      throw new Error('NodeSeek 消息分类不正确');
    }
    const groups = selectedGroup ? [selectedGroup] : (Object.keys(groupConfig) as NodeSeekGroup[]);
    const results = await Promise.all(
      groups.map(async (group) => {
        const data = await fetchJson(`/api/notification/${group}/list`, options);
        const rows = findRows(data, groupConfig[group].listKey);
        if (!rows) throw new Error('NodeSeek 消息返回内容格式不正确');
        const items = rows.map((row) => rowNotification(group, row, options.userId)).filter(Boolean);
        return annotateSourceDiagnosticSummary(
          {
            items,
            candidateCount: rows.length
          },
          {
            parserVariant: 'nodeseek-notifications',
            candidateCount: rows.length,
            validCount: items.length,
            isExpectedEmpty: rows.length === 0,
            hasDegradation: items.length < rows.length
          }
        );
      })
    );
    const parsedItems = results.flatMap((result) => result.items) as ForumNotification[];
    const fallbackCounts = new Map<string, number>();
    for (const { id } of parsedItems) {
      if (id.startsWith('message:fallback:')) fallbackCounts.set(id, (fallbackCounts.get(id) || 0) + 1);
    }
    const visible = options.unreadOnly ? parsedItems.filter((item) => item.unread) : parsedItems;
    const items = sortKnownTimes(
      fallbackCounts.size ? visible.filter(({ id }) => (fallbackCounts.get(id) || 0) < 2) : visible,
      'newest'
    );
    const quality = notificationPageQuality(
      results.reduce((count, result) => count + result.candidateCount, 0),
      parsedItems.length,
      fallbackCounts.size > 0 || parsedItems.some((item) => item.readStatusUnknown)
    );
    return mergeSourceDiagnosticSummaries(
      { items, cursor: null, hasMore: false, quality },
      'nodeseek-notifications',
      results,
      {
        filteredCount: parsedItems.length - visible.length,
        ...(quality !== 'complete' ? { hasDegradation: true } : {})
      }
    );
  },

  async readUnreadSnapshot(options: NotificationAdapterAccess) {
    const data = await fetchJson('/api/notification/unread-count', options);
    const counts = [
      count(data, 'atMe', 'at_me', 'mention'),
      count(data, 'reply', 'replyCount'),
      count(data, 'message', 'messages', 'msg')
    ];
    if (counts.some((value) => value === undefined)) throw new Error('NodeSeek 未读数量格式不正确');
    const total = counts.reduce<number>((sum, value) => sum + value!, 0);
    return { total, checkedAt: new Date().toISOString() };
  },

  async loadDetail(item: ForumNotification, options: NotificationAdapterAccess): Promise<NotificationDetail> {
    const continuation = options.nodeSeekScan;
    if (
      continuation &&
      (continuation.identityKey !== options.identityKey ||
        continuation.itemId !== item.id ||
        item.target.type !== 'topic-post' ||
        continuation.cursor.topicId !== item.target.topicId ||
        continuation.cursor.commentId !== positiveInteger(item.target.postId || ''))
    )
      throw new Error('NodeSeek 继续查找与当前消息或账号不匹配');
    if (item.target.type === 'private-conversation') {
      const conversationId = String(privateReceiverUid(item));
      const data = await fetchJson(`/api/notification/message/with/${encodeURIComponent(conversationId)}`, options);
      const rows = findRows(data, ['msgArray', 'messageList', 'list', 'data']);
      if (!rows) throw new Error('NodeSeek 消息返回内容格式不正确');
      const messages = sortKnownTimes(
        rows.flatMap((row, index) => {
          const id = text(row, 'id', 'message_id', 'msg_id') || `${conversationId}:${index}`;
          const isMarkdown = bool(row, 'is_markdown', 'markdown') ?? true;
          const content = isMarkdown
            ? [row.content, row.message].find(
                (value): value is string => typeof value === 'string' && Boolean(value.trim())
              )
            : text(row, 'content', 'message');
          if (!content) return [];
          const senderId = text(row, 'sender_id', 'from', 'member_id', 'uid');
          const createdValue = text(row, 'created_at', 'time', 'sent_at');
          return [
            {
              id,
              author: senderId === options.userId ? '我' : item.actor.name,
              ...(isMarkdown ? { contentHtml: nodeSeekMarkdownToHtml(content) } : { contentText: content }),
              createdAt: toIsoString(createdValue) || null,
              mine: senderId === options.userId,
              unread: privateMessageUnread(row, senderId, options.userId),
              senderId
            }
          ];
        }),
        'oldest'
      );
      const unreadMessageIds: string[] = [];
      const unknownReadMessageIds: string[] = [];
      for (const message of messages) {
        if (message.senderId !== conversationId || message.unread === false) continue;
        if (message.unread && /^\d+$/.test(message.id)) unreadMessageIds.push(message.id);
        else unknownReadMessageIds.push(message.id);
      }
      return {
        notification: item,
        title: item.actor.name,
        messages: messages.map(({ unread: _unread, senderId: _senderId, ...message }) => message),
        reply: { format: 'markdown' },
        unreadMessageIds,
        ...(unknownReadMessageIds.length && { unknownReadMessageIds })
      };
    }
    if (item.target.type !== 'topic' && item.target.type !== 'topic-post') {
      return { notification: item, title: item.title, contentText: item.preview };
    }
    const readerOptions = {
      authenticated: true,
      fetcher: options.fetcher,
      nodeSeekUserAgent: options.userAgent,
      signal: options.signal,
      timeoutMs: options.timeoutMs
    };
    if (item.target.type === 'topic') {
      const topic = await getNodeSeekTopic(item.target.topicId, readerOptions);
      return { notification: item, title: topic.title, contentHtml: topic.contentHtml, topic };
    }
    const initial = continuation ? undefined : await getNodeSeekTopic(item.target.topicId, readerOptions);
    const topic = initial || continuation!.topic;
    const floor = item.target.postNumber;
    const commentId = positiveInteger(item.target.postId || '');
    const matchesTarget = (candidate: Reply) =>
      commentId ? candidate.commentId === commentId : candidate.floor === floor;
    let reply = initial?.replies.find(matchesTarget);
    if (!reply) {
      try {
        const pageResult = await getNodeSeekReplies(item.target.topicId, {
          ...readerOptions,
          initialTopicPageRead: Boolean(initial),
          order: 'oldest',
          position: {
            kind: 'target',
            target: {
              ...(commentId ? { commentId } : {}),
              ...(continuation ? { nodeSeekScan: continuation.cursor } : {}),
              ...(floor ? { floor } : {})
            }
          }
        });
        reply = pageResult.items.find(matchesTarget);
      } catch (error) {
        if (!(error instanceof NodeSeekReplySearchIncomplete)) throw error;
        const { source, id, title, author, url, createdAt } = topic;
        throw new NodeSeekNotificationSearchIncomplete(
          error.cursor,
          { source, id, title, author, url, createdAt },
          item.id,
          options.identityKey
        );
      }
    }
    if (!reply) throw new Error('NodeSeek 消息对应的帖子内容未找到');
    return { notification: item, title: topic.title, contentHtml: reply.contentHtml, topic };
  },

  async markRead(
    item: ForumNotification,
    detail: NotificationDetail,
    options: NotificationAdapterAccess
  ): Promise<NotificationMarkResult> {
    const group = item.target.type === 'private-conversation' ? 'message' : item.remoteGroup;
    const ids = group === 'message' ? detail.unreadMessageIds || [] : item.remoteReadId ? [item.remoteReadId] : [];
    if (!ids.length) return { confirmed: false, message: '原站没有返回可确认的未读标识' };
    if (!ids.every((id) => /^\d+$/.test(id))) {
      return { confirmed: false, message: '原站返回的未读标识不正确' };
    }
    const field =
      group === 'at-me' ? 'atMe' : group === 'reply-to-me' ? 'replys' : group === 'message' ? 'messages' : '';
    if (!field) return { confirmed: false, message: '该消息类型暂不支持标记已读' };
    const result = await runNodeSeekAction({
      request: {
        path: `/api/notification/${group}/markViewed`,
        method: 'POST',
        headers: {},
        body: JSON.stringify({ [field]: ids.map(Number) })
      },
      fetcher: options.fetcher,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      userAgent: options.userAgent
    });
    return isRecord(result) && result.success === true
      ? { confirmed: true }
      : { confirmed: false, message: 'NodeSeek 未确认消息已读，请刷新核对原站状态' };
  },

  async replyToConversation(
    item: ForumNotification,
    content: string,
    options: NotificationAdapterAccess
  ): Promise<NotificationReplyResult> {
    const receiverUid = privateReceiverUid(item);
    if (!content.trim()) throw new Error('请输入回复内容');
    const data = await runNodeSeekAction({
      request: {
        path: '/api/notification/message/send',
        method: 'POST',
        headers: {},
        body: JSON.stringify({ receiverUid, content, markdown: true })
      },
      fetcher: options.fetcher,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      userAgent: options.userAgent
    });
    const receipt = nodeSeekReplyReceipt(data);
    if (receipt.kind === 'rejected') throw Object.assign(new Error(receipt.message), { serverRejected: true });
    if (receipt.kind !== 'confirmed') return { kind: 'unconfirmed', message: 'NodeSeek 未确认私信已发送' };
    return { kind: 'confirmed', ...(receipt.message ? { message: receipt.message } : {}) };
  },

  async markAllRead(options: NotificationAdapterAccess): Promise<NotificationMarkResult> {
    for (const group of ['at-me', 'reply-to-me', 'message'] as const) {
      const data = await runNodeSeekAction({
        request: {
          path: `/api/notification/${group}/markViewed?all=true`,
          method: 'POST',
          headers: {},
          body: undefined
        },
        fetcher: options.fetcher,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        userAgent: options.userAgent
      });
      if (!isRecord(data) || data.success !== true) {
        return { confirmed: false, message: 'NodeSeek 未确认全部消息已读，请刷新核对原站状态' };
      }
    }
    return { confirmed: true };
  }
} satisfies NotificationAdapter;
