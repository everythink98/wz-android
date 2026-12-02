import { positiveInteger } from '@/domain/forum/numericValues';
import { discourseTopicPath } from '@/domain/forum/topicLinkIdentity.cjs';
import {
  escapeHtmlText,
  hasRenderableHtmlContent,
  isRecord,
  parseForumContentHtml,
  recordText as text,
  textContentFromHtml,
  transformForumElements,
  toIsoString
} from '@/domain/forum/html';
import type { Reply, TopicPoll } from '@/domain/forum/models';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import { discoursePostPolicy } from '@/sources/discourse/policy';
import { notificationPageQuality } from '@/domain/notifications/notificationQuality';
import {
  annotateSourceDiagnosticSummary,
  copySourceDiagnosticSummary
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import type {
  ForumNotification,
  NotificationCategory,
  NotificationDetail,
  NotificationMarkResult,
  NotificationMessagePage,
  NotificationPage,
  NotificationReplyResult
} from '@/domain/notifications/models';
import type { NotificationAdapter, NotificationAdapterAccess, NotificationListOptions } from './notificationAdapter';
import { discourseAvatarUrl } from '@/sources/discourse/content';
import { discourseDisplayName } from '@/sources/discourse/model';
import { fetchLinuxDoJson, getLinuxDoConversationPage, getLinuxDoReply } from '@/sources/linuxdo/reader';
import { LINUXDO_BASE_URL } from '@/sources/linuxdo/protocol';
import { runLinuxDoAction } from '@/sources/linuxdo/actionClient';
import { sanitizeLinuxDoContentHtml } from '@/sources/linuxdo/parser';
import { buildDiscourseActionRequest, type DiscourseActionRequest } from '@/sources/discourse/actionRequest';
import { discourseReplyReceipt } from './replyReceipt';
import { sourceErrorFromUnknown } from './sourceErrors';
import { isCanceledRequest } from '@/platform/network/errors';

const typeKinds = new Map<number, ForumNotification['kind']>([
  [1, 'mention'],
  [15, 'mention'],
  [29, 'mention'],
  [32, 'mention'],
  [2, 'reply'],
  [3, 'reply'],
  [33, 'reply'],
  [6, 'private-message'],
  [7, 'private-message'],
  [16, 'private-message'],
  [5, 'reaction'],
  [19, 'reaction'],
  [25, 'reaction']
]);

const knownSystemTypes = new Set([
  4, 8, 9, 10, 11, 12, 13, 14, 17, 18, 20, 21, 22, 23, 24, 26, 27, 28, 30, 31, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43,
  44, 45, 800, 801, 802, 900
]);

const discourseCoreCategories = [
  { id: 'all', label: '所有通知' },
  { id: 'replies', label: '回复' },
  { id: 'likes', label: '赞' },
  { id: 'messages', label: '个人信息' }
] as const satisfies readonly NotificationCategory[];

const discourseChatCategory = { id: 'chat', label: '聊天通知' } as const satisfies NotificationCategory;
const discourseOtherCategory = { id: 'other', label: '其他通知' } as const satisfies NotificationCategory;
const discourseChatTypeNames = new Set([
  'chat_invitation',
  'chat_mention',
  'chat_message',
  'chat_quoted',
  'chat_watched_thread'
]);
const discourseCategoryTypeNames = {
  replies: ['mentioned', 'group_mentioned', 'posted', 'quoted', 'replied'],
  likes: ['liked', 'liked_consolidated', 'reaction'],
  chat: [...discourseChatTypeNames]
} as const;
const discourseExcludedFromOtherTypeNames = new Set([
  ...discourseCategoryTypeNames.replies,
  ...discourseCategoryTypeNames.likes,
  ...discourseCategoryTypeNames.chat,
  'private_message',
  'group_message_summary',
  'bookmark_reminder'
]);

function boolean(value: unknown) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function notificationKind(value: unknown) {
  const type = Number(value);
  return typeKinds.get(type) || (knownSystemTypes.has(type) ? 'system' : 'other');
}

async function fetchSite(options: NotificationAdapterAccess) {
  return fetchLinuxDoJson<Record<string, unknown>>('/site.json', undefined, {
    fetcher: options.fetcher,
    linuxDoAccess: { authenticated: true, userAgent: options.userAgent },
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    browserFetchIntent: { owner: 'account', priority: 'background' }
  });
}

function notificationTypeNames(site: Record<string, unknown>) {
  const types = site.notification_types;
  if (isRecord(types)) return Object.keys(types);
  return Array.isArray(types) ? types.filter((value): value is string => typeof value === 'string') : [];
}

function notificationTypeIds(site: Record<string, unknown>, names: readonly string[]) {
  const types = site.notification_types;
  if (!isRecord(types)) return new Set<number>();
  return new Set(
    names.flatMap((name) => {
      const id = Number(types[name]);
      return Number.isInteger(id) && id > 0 ? [id] : [];
    })
  );
}

async function categoryTypeIds(categoryId: string, options: NotificationListOptions) {
  if (categoryId === 'all') return undefined;
  const site = await fetchSite(options);
  const names =
    categoryId === 'other'
      ? notificationTypeNames(site).filter((name) => !discourseExcludedFromOtherTypeNames.has(name))
      : discourseCategoryTypeNames[categoryId as keyof typeof discourseCategoryTypeNames] || [];
  return notificationTypeIds(site, names);
}

function withoutOwnConversationActor(item: ForumNotification, ownUsername?: string): ForumNotification {
  if (
    item.target.type !== 'private-conversation' ||
    !ownUsername ||
    item.actor.id?.toLowerCase() !== ownUsername.trim().toLowerCase()
  )
    return item;
  const { id: _id, ...actor } = item.actor;
  return { ...item, actor };
}

function discourseNotificationTitle(value: Record<string, unknown>, data: Record<string, unknown> = {}) {
  const plain =
    text(value, 'title', 'topic_title', 'unicode_title') || text(data, 'topic_title', 'title', 'unicode_title');
  if (plain) return plain;
  const fancy = text(value, 'fancy_title') || text(data, 'fancy_title');
  return textContentFromHtml(fancy, { includeImageAlt: true, preserveInlineText: true });
}

function parseNotification(value: unknown, ownUsername?: string): ForumNotification | null {
  if (!isRecord(value)) return null;
  const id = text(value, 'id');
  if (!id) return null;
  const data = isRecord(value.data) ? value.data : {};
  const actorUsername = text(data, 'username', 'original_username');
  const actorName =
    text(value, 'acting_user_name') ||
    text(data, 'display_name', 'name', 'original_name', 'display_username', 'acting_user_name') ||
    actorUsername ||
    '站内消息';
  const topicId = text(value, 'topic_id') || text(data, 'topic_id');
  const postNumber = positiveInteger(value.post_number ?? data.post_number);
  const postId = text(value, 'post_id') || text(data, 'original_post_id', 'post_id');
  const slug = text(value, 'slug') || text(data, 'topic_slug');
  const baseUrl = LINUXDO_BASE_URL;
  const createdValue = text(value, 'created_at');
  const title = discourseNotificationTitle(value, data) || text(data, 'message', 'badge_name') || '站内消息';
  const preview = textContentFromHtml(text(data, 'excerpt', 'post_excerpt', 'description'));
  const avatarTemplate = text(value, 'acting_user_avatar_template') || text(data, 'avatar_template');
  const kind = notificationKind(value.notification_type);
  const topicUrl = topicId ? baseUrl + discourseTopicPath(topicId, slug, postNumber) : '';
  const target = topicId
    ? kind === 'private-message'
      ? ({ type: 'private-conversation', conversationId: topicId } as const)
      : postId
        ? ({
            type: 'topic-post',
            topicId,
            ...(postNumber ? { postNumber } : {}),
            postId,
            url: topicUrl
          } as const)
        : postNumber
          ? ({ type: 'topic-post', topicId, postNumber, url: topicUrl } as const)
          : ({ type: 'topic', topicId, url: topicUrl } as const)
    : ({ type: 'information' } as const);
  return withoutOwnConversationActor(
    {
      source: 'linuxdo',
      id,
      kind,
      actor: {
        name: actorName,
        ...(actorUsername ? { id: actorUsername } : {}),
        ...(avatarTemplate ? { avatarUrl: discourseAvatarUrl(avatarTemplate, baseUrl) } : {})
      },
      title,
      ...(preview ? { preview } : {}),
      createdAt: toIsoString(createdValue) || null,
      ...(!toIsoString(createdValue) && createdValue ? { displayTime: createdValue } : {}),
      unread: value.read !== true,
      target,
      remoteGroup: String(value.notification_type ?? ''),
      remoteReadId: id
    },
    ownUsername
  );
}

async function fetchNotifications(options: NotificationListOptions, offset: number, limit: number) {
  const categoryId = options.categoryId || 'all';
  if (!['all', 'replies', 'likes', 'messages', 'chat', 'other'].includes(categoryId)) {
    throw new Error('linux.do 消息分类不正确');
  }
  const params: Record<string, string | number | (string | number)[]> = {
    offset,
    limit,
    filter: options.unreadOnly ? 'unread' : 'all'
  };
  return fetchLinuxDoJson<Record<string, unknown>>('/notifications', params, {
    fetcher: options.fetcher,
    linuxDoAccess: { authenticated: true, userAgent: options.userAgent },
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    browserFetchIntent: { owner: 'account', priority: 'background' }
  });
}

async function fetchPrivateMessageTopics(options: NotificationListOptions) {
  const username = options.username?.trim();
  if (!username) throw new Error('linux.do 当前账号缺少用户名');
  const path = `/u/${encodeURIComponent(username)}/user-menu-private-messages`;
  return fetchLinuxDoJson<Record<string, unknown>>(path, undefined, {
    fetcher: options.fetcher,
    linuxDoAccess: { authenticated: true, userAgent: options.userAgent },
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    browserFetchIntent: { owner: 'account', priority: 'background' }
  });
}

function privateMessageItems(data: Record<string, unknown>, ownUsername: string, unreadOnly: boolean) {
  if (
    !Array.isArray(data.topics) ||
    !Array.isArray(data.users) ||
    !Array.isArray(data.unread_notifications) ||
    !Array.isArray(data.read_notifications)
  ) {
    throw new Error('linux.do 私信列表格式不正确');
  }
  const users = data.users.filter(isRecord);
  const userById = new Map(users.map((user) => [text(user, 'id'), user]));
  let filteredCount = 0;
  const notifications = [...data.unread_notifications, ...data.read_notifications].flatMap((value) => {
    const item = parseNotification(value, ownUsername);
    if (!item) return [];
    if (unreadOnly && !item.unread) {
      filteredCount += 1;
      return [];
    }
    if (item.target.type !== 'private-conversation') return [item];
    return [
      {
        ...item,
        id: `private-notification:${item.id}`,
        remoteGroup: 'private-message-notification'
      } satisfies ForumNotification
    ];
  });
  const topics = data.topics.flatMap((value) => {
    if (!isRecord(value)) return [];
    const id = text(value, 'id');
    if (!id) return [];
    const participants = Array.isArray(value.participants) ? value.participants : [];
    const participantUsers = participants.map((entry) =>
      isRecord(entry) ? userById.get(text(entry, 'user_id')) : undefined
    );
    const peers = new Map(
      participantUsers.flatMap((user) => {
        const username = user ? text(user, 'username').toLowerCase() : '';
        return user && username && username !== ownUsername.toLowerCase() ? [[username, user] as const] : [];
      })
    );
    const actor =
      peers.size === 1 && participantUsers.every((user) => user && text(user, 'username'))
        ? peers.values().next().value
        : undefined;
    const actorUsername = actor ? text(actor, 'username') : '';
    const actorName = discourseDisplayName(actor) || actorUsername || '私信会话';
    const avatarTemplate = actor ? text(actor, 'avatar_template') : '';
    const unread = boolean(value.unread) || Number(value.unread_posts) > 0;
    if (unreadOnly && !unread) {
      filteredCount += 1;
      return [];
    }
    const createdValue = text(value, 'bumped_at', 'last_posted_at', 'created_at');
    return [
      {
        source: 'linuxdo',
        id: `private-topic:${id}`,
        kind: 'private-message',
        actor: {
          ...(actorUsername ? { id: actorUsername } : {}),
          name: actorName,
          ...(avatarTemplate ? { avatarUrl: discourseAvatarUrl(avatarTemplate, LINUXDO_BASE_URL) } : {})
        },
        title: discourseNotificationTitle(value) || '个人信息',
        createdAt: toIsoString(createdValue) || null,
        ...(!toIsoString(createdValue) && createdValue ? { displayTime: createdValue } : {}),
        unread,
        target: { type: 'private-conversation', conversationId: id },
        remoteGroup: 'private-message-topic'
      } satisfies ForumNotification
    ];
  });
  const items = [...notifications, ...topics];
  const candidateCount = data.unread_notifications.length + data.read_notifications.length + data.topics.length;
  return annotateSourceDiagnosticSummary(
    { items, quality: notificationPageQuality(candidateCount, items.length + filteredCount) },
    {
      parserVariant: 'discourse-private-messages',
      candidateCount,
      validCount: items.length + filteredCount,
      filteredCount,
      isExpectedEmpty: candidateCount === 0,
      hasDegradation: candidateCount > items.length + filteredCount
    }
  );
}

function notificationRows(data: Record<string, unknown>) {
  if (!Array.isArray(data.notifications)) {
    throw new Error('linux.do 消息返回内容格式不正确');
  }
  return data.notifications;
}

const readOptions = (options: NotificationAdapterAccess) => ({
  fetcher: options.fetcher,
  signal: options.signal,
  timeoutMs: options.timeoutMs,
  linuxDoAccess: { authenticated: true, userAgent: options.userAgent }
});

function conversationBody(reply: Reply) {
  if (!reply.polls?.length) return reply.contentHtml;
  const renderPoll = (poll: TopicPoll) =>
    '<p><strong>' +
    escapeHtmlText(poll.title || '投票') +
    '</strong></p><ul>' +
    poll.options.map((option) => '<li>' + escapeHtmlText(option.label) + '</li>').join('') +
    '</ul>';
  const remaining = new Map(reply.polls.map((poll) => [poll.name, poll]));
  const root = parseForumContentHtml(reply.contentHtml);
  transformForumElements(root, root.querySelectorAll('forum-discourse-poll'), (marker) => {
    const name = marker.getAttribute('name');
    const poll = remaining.get(name);
    if (!poll) return [];
    remaining.delete(name);
    return parseForumContentHtml(renderPoll(poll)).childNodes;
  });
  return root.toString() + Array.from(remaining.values(), renderPoll).join('');
}

function conversationMessages(
  page: Awaited<ReturnType<typeof getLinuxDoConversationPage>>,
  ownUsername?: string
): NotificationMessagePage {
  const username = ownUsername?.trim().toLowerCase() || '';
  return {
    messages: page.items.map((reply) => ({
      id: String(reply.commentId),
      author: reply.author,
      ...((reply.systemAction || reply.actionCode) && !hasRenderableHtmlContent(reply.contentHtml)
        ? {
            contentText:
              reply.actionCode === 'closed.enabled'
                ? '关闭了会话'
                : reply.actionCode === 'closed.disabled'
                  ? '重新打开了会话'
                  : '更新了会话'
          }
        : { contentHtml: conversationBody(reply) }),
      createdAt: reply.createdAt || null,
      mine: Boolean(username && reply.authorId?.toLowerCase() === username)
    })),
    olderCursor: page.olderCursor
  };
}

async function runMarkRead(id: string | undefined, options: NotificationAdapterAccess) {
  if (id && !/^\d+$/.test(id)) throw new Error('站内消息标识不正确');
  const request: DiscourseActionRequest = {
    path: '/notifications/mark-read',
    method: 'PUT' as const,
    headers: id ? { 'content-type': 'application/x-www-form-urlencoded' } : ({} as Record<string, string>),
    ...(id ? { body: new URLSearchParams({ id }).toString() } : {})
  };
  const result = await runLinuxDoAction({
    request,
    fetcher: options.fetcher,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    userAgent: options.userAgent
  });
  if (
    isRecord(result) &&
    (result.success === true || result.success === 'OK') &&
    !result.error &&
    !(Array.isArray(result.errors) ? result.errors.length : result.errors)
  )
    return { confirmed: true };
  return { confirmed: false, message: 'linux.do 未确认消息已读，请刷新核对原站状态' };
}

export const linuxDoNotificationAdapter = {
  async getCategories(options: NotificationAdapterAccess) {
    let hasChat = true;
    let discoveryFailed = false;
    try {
      const names = notificationTypeNames(await fetchSite(options));
      if (names.length) hasChat = names.some((name) => discourseChatTypeNames.has(name));
    } catch (error) {
      const kind = sourceErrorFromUnknown('linuxdo', error).kind;
      if (
        isCanceledRequest(error) ||
        kind === 'login-required' ||
        kind === 'login-expired' ||
        kind === 'verification-required'
      )
        throw error;
      // Optional Chat discovery may fail, but an authentication barrier must reach the caller.
      discoveryFailed = true;
    }
    const categories = [
      ...discourseCoreCategories,
      ...(hasChat ? [discourseChatCategory] : []),
      discourseOtherCategory
    ] satisfies readonly NotificationCategory[];
    return annotateSourceDiagnosticSummary(categories, {
      parserVariant: 'discourse-notifications',
      candidateCount: categories.length,
      validCount: categories.length,
      partialErrorCount: discoveryFailed ? 1 : 0
    });
  },

  async listPage(options: NotificationListOptions): Promise<NotificationPage> {
    const offset = Math.max(0, Number(options.cursor) || 0);
    const limit = Math.max(1, Math.min(60, options.limit || 30));
    if (options.categoryId === 'messages') {
      const data = await fetchPrivateMessageTopics(options);
      const result = privateMessageItems(data, options.username?.trim() || '', Boolean(options.unreadOnly));
      return copySourceDiagnosticSummary(
        {
          ...result,
          cursor: null,
          hasMore: false,
          historyNotice: '此分类仅展示原站菜单提供的近期私信，不含全部历史会话。'
        },
        result
      );
    }
    const selectedTypeIds = await categoryTypeIds(options.categoryId || 'all', options);
    if (selectedTypeIds?.size === 0)
      return annotateSourceDiagnosticSummary(
        { items: [], cursor: null, hasMore: false, quality: 'complete' },
        {
          parserVariant: 'discourse-notifications',
          isExpectedEmpty: true
        }
      );
    const data = await fetchNotifications(options, offset, limit);
    const rawRows = notificationRows(data);
    let filteredCount = 0;
    const items = rawRows.flatMap((row) => {
      const item = parseNotification(row, options.username);
      if (!item) return [];
      if ((options.unreadOnly && !item.unread) || (selectedTypeIds && !selectedTypeIds.has(Number(item.remoteGroup)))) {
        filteredCount++;
        return [];
      }
      return [item];
    });
    const candidateCount = rawRows.length;
    const validCount = items.length + filteredCount;
    let serverOffset: number | undefined;
    if (typeof data.load_more_notifications === 'string') {
      try {
        const link = new URL(data.load_more_notifications, LINUXDO_BASE_URL);
        const next = positiveInteger(link.searchParams.get('offset'));
        if (
          link.origin === LINUXDO_BASE_URL &&
          /^\/notifications(?:\.json)?$/.test(link.pathname) &&
          next &&
          next > offset
        )
          serverOffset = next;
      } catch {
        /* A malformed optional link leaves the row-count cursor in place. */
      }
    }
    const nextOffset = serverOffset ?? offset + rawRows.length;
    const total = Number(data.total_rows_notifications ?? data.total_rows ?? NaN);
    const hasMore =
      nextOffset > offset &&
      (Number.isSafeInteger(total) && total >= 0
        ? total > nextOffset
        : rawRows.length > 0 && (serverOffset !== undefined || data.load_more_notifications === true));
    return annotateSourceDiagnosticSummary(
      {
        items,
        cursor: hasMore ? String(nextOffset) : null,
        hasMore,
        quality: notificationPageQuality(candidateCount, validCount)
      },
      {
        parserVariant: 'discourse-notifications',
        candidateCount,
        validCount,
        filteredCount,
        isExpectedEmpty: candidateCount === filteredCount,
        hasDegradation: candidateCount > validCount
      }
    );
  },

  async readUnreadSnapshot(options: NotificationAdapterAccess) {
    const data = await fetchNotifications({ ...options, unreadOnly: true, limit: 60 }, 0, 60);
    notificationRows(data);
    const rawTotal = data.total_rows_notifications ?? data.total_rows;
    const total = Number(rawTotal);
    if (
      !['number', 'string'].includes(typeof rawTotal) ||
      rawTotal === '' ||
      !Number.isSafeInteger(total) ||
      total < 0
    ) {
      throw new Error('linux.do 未读数量格式不正确');
    }
    return { total, checkedAt: new Date().toISOString() };
  },

  async loadDetail(item: ForumNotification, options: NotificationAdapterAccess): Promise<NotificationDetail> {
    if (item.target.type === 'private-conversation') {
      const page = await getLinuxDoConversationPage(item.target.conversationId, {
        ...readOptions(options),
        trackVisit: true
      });
      const history = conversationMessages(page, options.username);
      return {
        notification: withoutOwnConversationActor(item, options.username),
        title: page.topic.title,
        messages: history.messages,
        messageHistory: { olderCursor: history.olderCursor },
        reply: { format: 'markdown' },
        topic: page.topic
      };
    }
    if (item.target.type === 'topic') {
      return {
        notification: item,
        title: item.title,
        contentText: item.preview || item.title,
        topic: {
          source: 'linuxdo',
          id: item.target.topicId,
          title: item.title,
          author: item.actor.name,
          url: item.target.url,
          createdAt: item.createdAt || ''
        }
      };
    }
    if (item.target.type !== 'topic-post') {
      return { notification: item, title: item.title, contentText: item.preview || item.title };
    }
    let contentHtml: string;
    let policy: DiscoursePostPolicy | undefined;
    let author = item.actor.name;
    let createdAt = item.createdAt || '';
    if (item.target.postId) {
      const path = `/posts/${encodeURIComponent(item.target.postId)}.json`;
      const data = await fetchLinuxDoJson<Record<string, unknown>>(path, undefined, {
        fetcher: options.fetcher,
        linuxDoAccess: { authenticated: true, userAgent: options.userAgent },
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        browserFetchIntent: { owner: 'topic', priority: 'foreground' }
      });
      const cooked = text(data, 'cooked');
      if (!cooked) throw new Error('站内消息对应的帖子内容未找到');
      contentHtml = sanitizeLinuxDoContentHtml(cooked, undefined);
      policy = discoursePostPolicy(data);
      author = discourseDisplayName(data) || text(data, 'username') || author;
      createdAt = toIsoString(text(data, 'created_at')) || createdAt;
    } else if (item.target.postNumber) {
      const reply = await getLinuxDoReply(item.target.topicId, item.target.postNumber, readOptions(options));
      contentHtml = reply.contentHtml;
      policy = reply.policy;
      author = reply.author || author;
      createdAt = reply.createdAt || createdAt;
    } else {
      throw new Error('站内消息没有可定位的帖子');
    }
    return {
      notification: item,
      title: item.title,
      contentHtml,
      ...(policy ? { policy } : {}),
      topic: {
        source: 'linuxdo',
        id: item.target.topicId,
        title: item.title,
        author,
        url: item.target.url,
        createdAt,
        replyCount: 0
      }
    };
  },

  async loadEarlierMessages(
    item: ForumNotification,
    cursor: string,
    options: NotificationAdapterAccess
  ): Promise<NotificationMessagePage> {
    if (item.target.type !== 'private-conversation') throw new Error('私信会话标识不正确');
    const page = await getLinuxDoConversationPage(item.target.conversationId, {
      ...readOptions(options),
      beforePostId: cursor
    });
    return conversationMessages(page, options.username);
  },

  async replyToConversation(
    item: ForumNotification,
    content: string,
    options: NotificationAdapterAccess
  ): Promise<NotificationReplyResult> {
    if (item.target.type !== 'private-conversation' || !/^\d+$/.test(item.target.conversationId)) {
      throw new Error('私信会话标识不正确');
    }
    const request = buildDiscourseActionRequest({
      type: 'reply',
      topicId: item.target.conversationId,
      content
    });
    const result = await runLinuxDoAction({
      request,
      fetcher: options.fetcher,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      userAgent: options.userAgent
    });
    const receipt = discourseReplyReceipt(result, item.target.conversationId);
    if (receipt.kind === 'rejected') throw Object.assign(new Error(receipt.message), { serverRejected: true });
    return receipt.kind === 'confirmed' && receipt.postId
      ? { confirmed: true }
      : { confirmed: false, message: '原站未确认发送成功，请刷新会话后确认。' };
  },

  async markRead(
    item: ForumNotification,
    _detail: NotificationDetail,
    options: NotificationAdapterAccess
  ): Promise<NotificationMarkResult> {
    if (
      item.target.type === 'private-conversation' &&
      !item.remoteReadId &&
      item.id === `private-topic:${item.target.conversationId}`
    )
      return { confirmed: true };
    const id = item.remoteReadId || item.id;
    return runMarkRead(id, options);
  },

  async markAllRead(options: NotificationAdapterAccess): Promise<NotificationMarkResult> {
    return runMarkRead(undefined, options);
  }
} satisfies NotificationAdapter;
