import { z } from 'zod';
import { positiveInteger } from '@/domain/forum/numericValues';
import { discourseTopicPath } from '@/domain/forum/topicLinkIdentity.cjs';
import {
  absoluteUrl,
  escapeHtmlAttribute,
  escapeHtmlText,
  hasRenderableHtmlContent,
  parseForumContentHtml,
  textContentFromHtml,
  transformForumElements,
  toIsoString
} from '@/domain/forum/html';
import { isRecord, recordText as text } from '@/domain/shared/record';
import type { Reply, TopicPoll } from '@/domain/forum/models';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import { discoursePostPolicy } from '@/sources/discourse/policy';
import { notificationPageError, notificationPageQuality } from '@/domain/notifications/notificationQuality';
import { privateTopicConversationId, privateTopicNotificationId } from '@/domain/notifications/conversations';
import {
  annotateSourceDiagnosticSummary,
  mergeSourceDiagnosticSummaries
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import type {
  ChatDirectory,
  ChatThread,
  ForumNotification,
  NotificationCategory,
  NotificationDetail,
  NotificationMarkResult,
  NotificationMessage,
  NotificationMessagePage,
  NotificationPage,
  NotificationReplyResult
} from '@/domain/notifications/models';
import {
  CHAT_HISTORY_PAGE_LIMIT,
  CHAT_HISTORY_PAGE_SIZE,
  chatApiId,
  chatApiNumericId,
  chatHistoryAnchor,
  maxDefined,
  type ChatChannelHistory,
  type ChatChannelRequest,
  type ChatDeliveryReader,
  type ChatHistoryMessage,
  type ChatThreadConfirmation,
  type ChatThreadRequest,
  type ChatThreadTail,
  type ChatThreadTarget
} from '@/domain/notifications/chatDelivery';
import type {
  NotificationAdapter,
  NotificationAdapterAccess,
  NotificationListOptions,
  NotificationSnapshotOptions
} from '@/sources/notificationAdapter';
import { discourseAvatarUrl } from '@/sources/discourse/content';
import { discourseDisplayName, discoursePostId } from '@/sources/discourse/model';
import { fetchLinuxDoJson, fetchLinuxDoJsonWithMeta } from './reader';
import { getLinuxDoConversationPage, getLinuxDoReply, linuxDoPrivateReadFloor, readLinuxDoReplyTarget } from './topic';
import { linuxDoAccountRecheckError, LINUXDO_BASE_URL } from './protocol';
import { fetchLinuxDoCurrentUser } from './account';
import { getLinuxDoCsrfToken, runLinuxDoAction } from './actionClient';
import { sanitizeLinuxDoContentHtml } from './parser';
import { discourseWriteEvidence, type DiscourseActionRequest } from '@/sources/discourse/actionRequest';
import { discourseChatReplyReceipt } from './replyReceipt';
import { submitLinuxDoReply } from './reply';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { isCanceledRequest } from '@/platform/network/errors';
import { RequestCanceledError, withRequestBeforeSend } from '@/platform/network/request';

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
  44, 45, 800, 801, 802, 900, 1000
]);
const chatMessageNotificationTypes = new Set([29, 30, 32, 33, 40]);

const discourseCoreCategories = [
  { id: 'all', label: '所有通知' },
  { id: 'replies', label: '回复' },
  { id: 'likes', label: '赞' },
  { id: 'messages', label: '个人信息' }
] as const satisfies readonly NotificationCategory[];

const discourseChatCategory = { id: 'chat', label: '聊天通知' } as const satisfies NotificationCategory;
const discourseChatConversationsCategory = {
  id: 'chat-conversations',
  label: '聊天室'
} as const satisfies NotificationCategory;
const discourseOtherCategory = { id: 'other', label: '其他通知' } as const satisfies NotificationCategory;
const discourseChatTypeNames = new Set([
  'chat_invitation',
  'chat_mention',
  'chat_message',
  'chat_group_mention',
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
  'group_message_summary'
]);

function boolean(value: unknown) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function notificationListRequest(options: NotificationAdapterAccess) {
  return {
    fetcher: options.fetcher,
    linuxDoAccess: { authenticated: true, userAgent: options.userAgent },
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    browserFetchIntent: { owner: 'account', priority: 'background' }
  } as const;
}

async function fetchSite(options: NotificationAdapterAccess) {
  return fetchLinuxDoJson<Record<string, unknown>>('/site.json', undefined, notificationListRequest(options));
}

function notificationTypeNames(site: Record<string, unknown>) {
  const types = site.notification_types;
  if (isRecord(types)) return Object.keys(types);
  return Array.isArray(types) ? types.filter((value): value is string => typeof value === 'string') : [];
}

async function categoryTypes(categoryId: string, options: NotificationListOptions) {
  if (categoryId === 'all') return undefined;
  if (categoryId !== 'other' && !Object.hasOwn(discourseCategoryTypeNames, categoryId))
    throw new Error('linux.do 消息分类不正确');
  const site = await fetchSite(options);
  const names =
    categoryId === 'other'
      ? notificationTypeNames(site).filter((name) => !discourseExcludedFromOtherTypeNames.has(name))
      : discourseCategoryTypeNames[categoryId as keyof typeof discourseCategoryTypeNames];
  const types = site.notification_types;
  const selected = new Map<number, string>();
  if (isRecord(types)) {
    for (const name of names) {
      const id = positiveInteger(types[name]);
      if (id) selected.set(id, name);
    }
  }
  return selected;
}

function isOwnConversationActor(target: ForumNotification['target'], actorId?: string, ownUsername?: string) {
  return (
    target.type === 'private-conversation' &&
    !!ownUsername &&
    actorId?.toLowerCase() === ownUsername.trim().toLowerCase()
  );
}

function withoutOwnConversationActor(item: ForumNotification, ownUsername?: string): ForumNotification {
  if (!isOwnConversationActor(item.target, item.actor.id, ownUsername)) return item;
  const { id: _id, ...actor } = item.actor;
  return { ...item, actor };
}

function discourseNotificationTitle(value: Record<string, unknown>, data: Record<string, unknown> = {}) {
  const plain =
    text(value, 'title', 'topic_title', 'unicode_title') || text(data, 'topic_title', 'title', 'unicode_title');
  if (plain) return plain;
  const fancy = text(value, 'fancy_title') || text(data, 'fancy_title');
  return fancy && textContentFromHtml(fancy, { includeImageAlt: true, preserveInlineText: true });
}

const discourseTimestamp = z.iso.datetime({ offset: true });
const notificationHistoryCursor = z.object({
  before_created_at: discourseTimestamp,
  before_id: z.string().regex(/^[1-9]\d{0,18}$/)
});
const groupedUnreadNotifications = z.record(z.string().regex(/^\d+$/), z.number().int().nonnegative());

function discourseCreatedAtMs(value: unknown) {
  const parsed = discourseTimestamp.safeParse(typeof value === 'string' ? value.trim() : value);
  return parsed.success ? maxDefined(Date.parse(parsed.data)) : undefined;
}

function parseNotification(
  value: unknown,
  options: NotificationListOptions,
  selectedTypes?: ReadonlyMap<number, string>
): ForumNotification | 'filtered' | null {
  if (!isRecord(value)) return null;
  const id = text(value, 'id');
  if (!id) return null;
  const data = isRecord(value.data) ? value.data : {};
  const topicId = text(value, 'topic_id') || text(data, 'topic_id');
  const postNumber = discoursePostId(value.post_number ?? data.post_number);
  const postId = text(value, 'post_id') || text(data, 'original_post_id', 'post_id');
  const slug = text(value, 'slug') || text(data, 'topic_slug');
  const baseUrl = LINUXDO_BASE_URL;
  const type = Number(value.notification_type);
  const kind = typeKinds.get(type) || (knownSystemTypes.has(type) ? 'system' : 'other');
  const isChatMessageNotification = chatMessageNotificationTypes.has(type);
  const isChatNotification = isChatMessageNotification || type === 31;
  const chatChannelId = isChatNotification ? chatApiId(data.chat_channel_id) : undefined;
  const chatMessageId = isChatMessageNotification ? chatApiId(data.chat_message_id) : undefined;
  const chatThreadId = chatApiId(data.chat_thread_id);
  const chatThread = chatThreadId || type === 40 || (isChatNotification && data.chat_thread_id != null);
  const channelType: 'direct' | 'public' | undefined =
    data.is_direct_message_channel === true
      ? 'direct'
      : data.is_direct_message_channel === false
        ? 'public'
        : undefined;
  const whisper = !isChatNotification && Number(value.post_type ?? data.post_type) === 4;
  const topicUrl = topicId ? baseUrl + discourseTopicPath(topicId, slug, postNumber) : '';
  let target: ForumNotification['target'];
  if (chatThread) {
    target = {
      type: 'chat-thread',
      ...(chatChannelId ? { channelId: chatChannelId } : {}),
      ...(chatThreadId ? { threadId: chatThreadId } : {})
    };
  } else if (topicId) {
    if (kind === 'private-message') target = { type: 'private-conversation', conversationId: topicId };
    else if (postId)
      target = { type: 'topic-post', topicId, ...(postNumber ? { postNumber } : {}), postId, url: topicUrl };
    else if (postNumber) target = { type: 'topic-post', topicId, postNumber, url: topicUrl };
    else target = { type: 'topic', topicId, url: topicUrl };
  } else if (chatChannelId) {
    target = { type: 'chat-channel', channelId: chatChannelId, ...(channelType ? { channelType } : {}) };
  } else {
    target = { type: 'information' };
  }
  const privateEntry = options.categoryId === 'messages' && target.type === 'private-conversation';
  const remoteGroup = privateEntry ? 'private-message-notification' : String(value.notification_type ?? '');
  const unread = value.read !== true;
  const actorUsername = text(data, 'username', 'original_username');
  const ownActor = isOwnConversationActor(target, actorUsername, options.username);
  if ((options.unreadOnly && !unread) || (selectedTypes && !selectedTypes.has(Number(remoteGroup)))) return 'filtered';

  const actorName =
    text(value, 'acting_user_name') ||
    text(data, 'display_name', 'name', 'original_name', 'display_username', 'acting_user_name') ||
    actorUsername ||
    '站内消息';
  const createdValue = text(value, 'created_at');
  const createdAtMs = discourseCreatedAtMs(createdValue);
  const createdAt = createdAtMs === undefined ? null : new Date(createdAtMs).toISOString();
  const title =
    discourseNotificationTitle(value, data) ||
    (chatChannelId && text(data, 'chat_channel_title')) ||
    text(data, 'message', 'badge_name') ||
    '站内消息';
  const previewText =
    textContentFromHtml(text(data, 'excerpt', 'post_excerpt', 'description')) ||
    (type === 43 ? text(data, 'boost_raw') : '');
  const preview = whisper ? (previewText ? `工作人员私语 · ${previewText}` : '工作人员私语') : previewText;
  const avatarTemplate = text(value, 'acting_user_avatar_template') || text(data, 'avatar_template');
  return {
    source: 'linuxdo',
    id: privateEntry ? `private-notification:${id}` : id,
    kind,
    actor: {
      name: actorName,
      ...(actorUsername && !ownActor ? { id: actorUsername } : {}),
      ...(avatarTemplate ? { avatarUrl: discourseAvatarUrl(avatarTemplate, baseUrl) } : {})
    },
    title,
    ...(preview ? { preview } : {}),
    createdAt,
    ...(!createdAt && createdValue ? { displayTime: createdValue } : {}),
    unread,
    target,
    ...(isChatMessageNotification ? { chatNotification: true } : {}),
    ...(chatMessageId ? { chatMessageId } : {}),
    remoteGroup,
    remoteReadId: id
  };
}

function parseNotificationRows(
  groups: unknown[][],
  options: NotificationListOptions,
  selectedTypes?: ReadonlyMap<number, string>
) {
  const items: ForumNotification[] = [];
  let filteredCount = 0;
  for (const rows of groups) {
    for (const row of rows) {
      const item = parseNotification(row, options, selectedTypes);
      if (item === 'filtered') filteredCount++;
      else if (item) items.push(item);
    }
  }
  return { items, filteredCount };
}

function decodeNotificationCursor(params: URLSearchParams) {
  if (params.has('before_created_at') || params.has('before_id')) {
    if (params.has('offset')) return null;
    const parsed = notificationHistoryCursor.safeParse({
      before_created_at: params.get('before_created_at'),
      before_id: params.get('before_id')
    });
    return parsed.success ? parsed.data : null;
  }
  const offset = positiveInteger(params.get('offset'));
  return offset ? { offset } : null;
}

function notificationLinkCursor(value: string) {
  try {
    const url = new URL(value, LINUXDO_BASE_URL);
    if (
      url.origin !== LINUXDO_BASE_URL ||
      url.username ||
      url.password ||
      !/^\/notifications(?:\.json)?$/.test(url.pathname)
    )
      return null;
    const params = decodeNotificationCursor(url.searchParams);
    if (!params) return null;
    return 'offset' in params ? String(params.offset) : new URLSearchParams(params).toString();
  } catch {
    return null;
  }
}

async function fetchNotifications(
  options: NotificationListOptions,
  limit: number,
  position: ReturnType<typeof decodeNotificationCursor>,
  types?: string
) {
  const params: Record<string, string | number | (string | number)[]> = {
    ...position,
    limit,
    ...(options.unreadOnly ? { filter: 'unread' } : {}),
    ...(types ? { filter_by_types: types } : {})
  };
  return fetchLinuxDoJsonWithMeta<Record<string, unknown>>('/notifications', params, notificationListRequest(options), {
    requireObject: true
  });
}

const chatTrackingCount = z.number().int().nonnegative();
const chatTrackingEntry = z.object({
  unread_count: chatTrackingCount,
  mention_count: chatTrackingCount.optional(),
  watched_threads_unread_count: chatTrackingCount.optional()
});

function parseUnreadThreadOverview(value: unknown) {
  const threadsByChannel = new Map<string, ChatThread[]>();
  if (!isRecord(value)) return { threadsByChannel, complete: value == null };
  let complete = true;
  for (const [key, overview] of Object.entries(value)) {
    const channelId = chatApiId(key);
    if (!channelId || (overview != null && !Array.isArray(overview) && !isRecord(overview))) {
      complete = false;
      continue;
    }
    const entries = Array.isArray(overview)
      ? overview.map((entry: unknown) =>
          isRecord(entry)
            ? ([entry.thread_id ?? entry.id, entry.last_reply_created_at] as const)
            : ([entry, undefined] as const)
        )
      : isRecord(overview)
        ? Object.entries(overview)
        : [];
    const threads = new Map<string, ChatThread>();
    for (const [id, lastReply] of entries) {
      const threadId = chatApiId(id);
      if (!threadId) {
        complete = false;
        continue;
      }
      const lastReplyCreatedAtMs = maxDefined(
        threads.get(threadId)?.lastReplyCreatedAtMs,
        discourseCreatedAtMs(lastReply)
      );
      threads.set(threadId, { channelId, threadId, lastReplyCreatedAtMs });
    }
    if (threads.size) threadsByChannel.set(channelId, [...threads.values()]);
  }
  return { threadsByChannel, complete };
}

async function fetchChatDirectory(options: NotificationAdapterAccess) {
  const { data, responseDateMs } = await fetchLinuxDoJsonWithMeta<Record<string, unknown>>(
    '/chat/api/me/channels',
    undefined,
    notificationListRequest(options),
    { requireObject: true }
  );
  if (!Array.isArray(data.direct_message_channels) || !Array.isArray(data.public_channels)) {
    throw new Error('linux.do 聊天室列表格式不正确');
  }

  const rawTracking = isRecord(data.tracking) ? data.tracking.channel_tracking : undefined;
  const tracking = new Map<string, z.infer<typeof chatTrackingEntry>>();
  let trackingComplete = isRecord(rawTracking);
  if (isRecord(rawTracking)) {
    for (const [channelId, counts] of Object.entries(rawTracking)) {
      const parsed = chatTrackingEntry.safeParse(counts);
      if (chatApiId(channelId) && parsed.success) tracking.set(channelId, parsed.data);
      else trackingComplete = false;
    }
  }
  const { threadsByChannel, complete } = parseUnreadThreadOverview(data.unread_thread_overview);
  return {
    directChannels: data.direct_message_channels as unknown[],
    publicChannels: data.public_channels as unknown[],
    trackingComplete: trackingComplete && complete,
    tracking,
    threadsByChannel,
    responseDateMs
  };
}

function chatChannelUnread(
  counts: z.infer<typeof chatTrackingEntry> | undefined,
  threads: readonly ChatThread[] | undefined
) {
  return Boolean(
    counts?.unread_count || counts?.mention_count || counts?.watched_threads_unread_count || threads?.length
  );
}

async function listChatConversations(options: NotificationListOptions): Promise<NotificationPage> {
  return chatConversationPage(await fetchChatDirectory(options), options);
}

type ChatDirectoryResponse = Awaited<ReturnType<typeof fetchChatDirectory>>;

function chatConversationPage(directory: ChatDirectoryResponse, options: NotificationListOptions): NotificationPage {
  const { directChannels, publicChannels, tracking, threadsByChannel, trackingComplete } = directory;
  const groups = [{ channelType: 'direct' as const, channels: directChannels }];
  const channelGroups =
    options.categoryId === 'all' ? groups : [...groups, { channelType: 'public' as const, channels: publicChannels }];
  let filteredCount = 0;
  const items = channelGroups.flatMap(({ channelType, channels }) =>
    channels.flatMap((channel) => {
      if (!isRecord(channel)) return [];
      const id = chatApiId(channel.id);
      if (!id) return [];
      const lastMessage = isRecord(channel.last_message) ? channel.last_message : {};
      const unread = chatChannelUnread(tracking.get(id), threadsByChannel.get(id));
      if (options.unreadOnly && !unread) {
        filteredCount += 1;
        return [];
      }

      const title = text(channel, 'unicode_title', 'title') || (channelType === 'direct' ? '私聊' : '频道');
      const chatable = channel.chatable;
      const participants = isRecord(chatable) && Array.isArray(chatable.users) ? chatable.users : [];
      const avatar =
        channelType === 'direct' && participants.length === 1 && isRecord(participants[0])
          ? text(participants[0], 'avatar_template')
          : '';
      return [
        {
          source: 'linuxdo',
          id: `chat-channel:${id}`,
          kind: 'chat',
          actor: { name: title, ...(avatar ? { avatarUrl: discourseAvatarUrl(avatar, LINUXDO_BASE_URL) } : {}) },
          title,
          preview: lastMessage.deleted_at ? '' : text(lastMessage, 'excerpt'),
          createdAt: toIsoString(text(lastMessage, 'created_at')) || null,
          unread,
          target: { type: 'chat-channel', channelType, channelId: id }
        } satisfies ForumNotification
      ];
    })
  );
  const candidateCount = channelGroups.reduce((count, group) => count + group.channels.length, 0);
  const validCount = items.length + filteredCount;
  const trackingIncomplete = Boolean(options.unreadOnly && !trackingComplete);
  return annotateSourceDiagnosticSummary(
    {
      items,
      quality: notificationPageQuality(candidateCount, validCount, trackingIncomplete),
      cursor: null,
      hasMore: false
    },
    {
      parserVariant: 'discourse-notifications',
      candidateCount,
      validCount,
      filteredCount,
      isExpectedEmpty: !trackingIncomplete && candidateCount === filteredCount,
      hasDegradation: trackingIncomplete || validCount < candidateCount
    }
  );
}

async function fetchPrivateMessageTopics(options: NotificationListOptions) {
  const username = options.username?.trim();
  if (!username) throw new Error('linux.do 当前账号缺少用户名');
  const path = `/u/${encodeURIComponent(username)}/user-menu-private-messages`;
  return fetchLinuxDoJson<Record<string, unknown>>(path, undefined, notificationListRequest(options));
}

function privateConversationActor(
  topic: Record<string, unknown>,
  users: ReadonlyMap<string, Record<string, unknown>>,
  ownUsername: string
) {
  const participants = topic.participants;
  if (!Array.isArray(participants) || !participants.length) {
    return isRecord(topic.last_poster) ? topic.last_poster : undefined;
  }
  // 只有成员资料完整、除自己外恰有一个用户名时，才显示对方身份。
  let peer: Record<string, unknown> | undefined;
  let peerName = '';
  for (const entry of participants) {
    const user = isRecord(entry) ? users.get(text(entry, 'user_id')) : undefined;
    if (!user) return undefined;
    const username = text(user, 'username').toLowerCase();
    if (!username) return undefined;
    if (username === ownUsername) continue;
    if (peerName && peerName !== username) return undefined;
    peer = user;
    peerName = username;
  }
  return peer;
}

function privateMessagePage(data: Record<string, unknown>, options: NotificationListOptions): NotificationPage {
  if (
    !Array.isArray(data.topics) ||
    !Array.isArray(data.unread_notifications) ||
    !Array.isArray(data.read_notifications)
  ) {
    throw new Error('linux.do 私信列表格式不正确');
  }
  const { items, filteredCount: filteredNotifications } = parseNotificationRows(
    [data.unread_notifications, data.read_notifications],
    options
  );
  let filteredCount = filteredNotifications;
  const users = new Map<string, Record<string, unknown>>();
  if (Array.isArray(data.users)) {
    for (const user of data.users) if (isRecord(user)) users.set(text(user, 'id'), user);
  }
  const ownUsername = options.username?.trim().toLowerCase() || '';
  for (const value of data.topics) {
    if (!isRecord(value)) continue;
    const id = text(value, 'id');
    if (!id) continue;
    const unread = boolean(value.unread) || Number(value.unread_posts) > 0;
    if (options.unreadOnly && !unread) {
      filteredCount++;
      continue;
    }
    const actor = privateConversationActor(value, users, ownUsername);
    const actorUsername = actor ? text(actor, 'username') : '';
    const actorName = discourseDisplayName(actor) || actorUsername || '私信会话';
    const avatarTemplate = actor ? text(actor, 'avatar_template') : '';
    const createdValue = text(value, 'bumped_at', 'last_posted_at', 'created_at');
    const createdAt = toIsoString(createdValue) || null;
    items.push(
      withoutOwnConversationActor(
        {
          source: 'linuxdo',
          id: privateTopicNotificationId(id),
          kind: 'private-message',
          actor: {
            ...(actorUsername ? { id: actorUsername } : {}),
            name: actorName,
            ...(avatarTemplate ? { avatarUrl: discourseAvatarUrl(avatarTemplate, LINUXDO_BASE_URL) } : {})
          },
          title: discourseNotificationTitle(value) || '个人信息',
          createdAt: createdAt,
          ...(!createdAt && createdValue ? { displayTime: createdValue } : {}),
          unread,
          target: { type: 'private-conversation', conversationId: id },
          remoteGroup: 'private-message-topic'
        },
        ownUsername
      )
    );
  }
  const candidateCount = data.unread_notifications.length + data.read_notifications.length + data.topics.length;
  const validCount = items.length + filteredCount;
  return annotateSourceDiagnosticSummary(
    {
      items,
      quality: notificationPageQuality(candidateCount, validCount),
      cursor: null,
      hasMore: false,
      historyNotice: '此分类仅展示原站菜单提供的近期私信，不含全部历史会话。'
    },
    {
      parserVariant: 'discourse-private-messages',
      candidateCount,
      validCount,
      filteredCount,
      isExpectedEmpty: candidateCount === 0,
      hasDegradation: candidateCount > validCount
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
  linuxDoAccess: { authenticated: true, userAgent: options.userAgent, identityKey: options.identityKey }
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
      postNumber: reply.floor,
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
        : {
            contentHtml: (reply.postType === 4 ? '<p><strong>工作人员私语</strong></p>' : '') + conversationBody(reply)
          }),
      createdAt: reply.createdAt || null,
      mine: Boolean(username && reply.authorId?.toLowerCase() === username)
    })),
    olderCursor: page.olderCursor
  };
}

function requireChatChannelId(channelId: string) {
  const id = chatApiId(channelId);
  if (!id) throw new Error('聊天室会话标识不正确');
  return id;
}

function chatMessageContent(message: Record<string, unknown>) {
  if (message.deleted_at) return { contentText: '消息已删除' };
  const html = text(message, 'cooked');
  const cooked = html && sanitizeLinuxDoContentHtml(html, undefined);
  const body = text(message, 'message', 'excerpt');
  const uploads = Array.isArray(message.uploads) ? message.uploads : [];
  const attachments = uploads
    .map((upload) => {
      if (!isRecord(upload)) return '';
      const url = absoluteUrl(text(upload, 'url'), LINUXDO_BASE_URL);
      if (!url || !/^https?:\/\//i.test(url)) return '';
      const href = escapeHtmlAttribute(url);
      if (cooked.includes(href)) return '';
      const name = text(upload, 'original_filename') || '附件';
      if (/^(?:png|jpe?g|gif|webp|avif|heic)$/i.test(text(upload, 'extension'))) {
        const width = positiveInteger(upload.width);
        const height = positiveInteger(upload.height);
        const size = width && height ? ` width="${width}" height="${height}"` : '';
        return `<p><img src="${href}" alt="${escapeHtmlAttribute(name)}"${size}></p>`;
      }
      return `<p><a href="${href}">${escapeHtmlText(name)}</a></p>`;
    })
    .join('');
  if (cooked && hasRenderableHtmlContent(cooked)) return { contentHtml: cooked + attachments };
  if (attachments) {
    const plainHtml = body ? `<p>${escapeHtmlText(body).replace(/\r?\n/g, '<br>')}</p>` : '';
    return { contentHtml: plainHtml + attachments };
  }
  return { contentText: body };
}

type ChatMessagePosition = { targetId: string; direction?: 'past' | 'future' };

async function fetchChatMessages(
  channelId: string,
  options: NotificationAdapterAccess,
  { position, background }: { position?: ChatMessagePosition; background?: boolean } = {}
) {
  if (position && !chatApiId(position.targetId)) throw new Error('聊天室历史游标不正确');
  const data = await fetchLinuxDoJson<Record<string, unknown>>(
    `/chat/api/channels/${requireChatChannelId(channelId)}/messages`,
    {
      page_size: CHAT_HISTORY_PAGE_SIZE,
      ...(position ? { target_message_id: position.targetId } : {}),
      ...(position?.direction ? { direction: position.direction } : {})
    },
    {
      ...readOptions(options),
      browserFetchIntent: background
        ? { owner: 'account', priority: 'background' }
        : { owner: 'topic', priority: 'foreground' }
    },
    { requireObject: true }
  );
  const flag = position?.direction === 'future' ? 'can_load_more_future' : 'can_load_more_past';
  if (!Array.isArray(data.messages) || !isRecord(data.meta) || typeof data.meta[flag] !== 'boolean') {
    throw new Error('linux.do 聊天消息格式不正确');
  }
  return {
    messages: data.messages as unknown[],
    canLoadMorePast: data.meta.can_load_more_past === true,
    canLoadMoreFuture: data.meta.can_load_more_future === true
  };
}

function chatSender(user: Record<string, unknown>, options: NotificationAdapterAccess) {
  const username = typeof user.username === 'string' ? user.username.trim() : '';
  if (!username) return undefined;
  // The LinuxDo account adapter uses a username as userId, including all-digit usernames.
  const current = options.username?.trim() || options.userId.trim();
  return { username, mine: current ? username.toLowerCase() === current.toLowerCase() : undefined };
}

async function chatMessages(channelId: string, options: NotificationAdapterAccess, position?: ChatMessagePosition) {
  const data = await fetchChatMessages(channelId, options, { position });
  const messages = data.messages
    .map((value): NotificationMessage => {
      if (!isRecord(value)) throw new Error('linux.do 聊天消息标识不正确');
      const id = chatApiId(value.id);
      if (!id) throw new Error('linux.do 聊天消息标识不正确');
      if (value.chat_channel_id != null && chatApiId(value.chat_channel_id) !== channelId)
        throw new Error('linux.do 返回了其他会话的消息');
      const user = isRecord(value.user) ? value.user : {};
      const sender = chatSender(user, options);
      return {
        id,
        author: discourseDisplayName(user) || sender?.username || '发送者未知',
        createdAt: toIsoString(text(value, 'created_at')) || null,
        ...(sender?.mine === undefined ? {} : { mine: sender.mine }),
        ...chatMessageContent(value)
      };
    })
    .filter((message) => !position?.direction || message.id !== position.targetId);
  const olderCursor = position?.direction !== 'future' && data.canLoadMorePast ? messages[0]?.id : null;
  const newerCursor = position?.direction !== 'past' && data.canLoadMoreFuture ? messages.at(-1)?.id : null;
  if (olderCursor === undefined || newerCursor === undefined)
    throw new Error('linux.do 聊天记录分页未前进，请刷新后重试');
  return { messages, olderCursor, newerCursor };
}

function deliveryChatDirectory(directory: ChatDirectoryResponse): ChatDirectory {
  const { directChannels, publicChannels, tracking, trackingComplete, threadsByChannel, responseDateMs } = directory;
  if (!trackingComplete) throw notificationPageError('partial');

  const channels = [...directChannels, ...publicChannels].map((value) => {
    if (!isRecord(value)) throw notificationPageError('partial');
    const channelId = chatApiId(value.id);
    if (!channelId) throw notificationPageError('partial');
    const membership = value.current_user_membership;
    if (membership != null && !isRecord(membership)) throw notificationPageError('partial');
    const muted = isRecord(membership) && membership.muted === true;
    const counts = tracking.get(channelId);
    const threads = threadsByChannel.get(channelId);
    const unreadCount = counts?.unread_count;
    const threadActivity = Boolean(counts?.mention_count || counts?.watched_threads_unread_count || threads?.length);
    const marker = isRecord(membership) ? membership.last_read_message_id : undefined;
    const readThrough = marker === null || marker === 0 || marker === '0' ? 0 : chatApiNumericId(marker);
    if (marker !== undefined && readThrough === undefined) {
      throw notificationPageError('partial');
    }
    const last = value.last_message;
    if (last != null && !isRecord(last)) throw notificationPageError('partial');
    const headId = isRecord(last) ? chatApiNumericId(last.id) : undefined;
    if (isRecord(last) && last.id != null && headId === undefined) throw notificationPageError('partial');
    return {
      channelId,
      unreadCount,
      threadActivity,
      muted,
      ...(headId === undefined
        ? {}
        : {
            head: {
              id: headId,
              createdAtMs: discourseCreatedAtMs(isRecord(last) ? last.created_at : undefined)
            }
          }),
      ...(readThrough === undefined ? {} : { readThrough }),
      isRead: !muted && Boolean(counts && isRecord(membership) && !chatChannelUnread(counts, threads))
    };
  });
  return { channels, unreadThreads: [...threadsByChannel.values()].flat(), responseDateMs };
}

function chatHistoryMessage(value: unknown, channelId: string, threadId?: string) {
  if (!isRecord(value)) throw notificationPageError('partial');
  const id = chatApiNumericId(value.id);
  const actualThreadId = chatApiId(value.thread_id);
  if (
    id === undefined ||
    (value.chat_channel_id != null && chatApiId(value.chat_channel_id) !== channelId) ||
    (value.thread_id != null &&
      (actualThreadId === undefined || (threadId !== undefined && actualThreadId !== threadId)))
  ) {
    throw notificationPageError('partial');
  }
  return { id, createdAtMs: discourseCreatedAtMs(value.created_at), threadId: actualThreadId, value };
}

async function readChatChannel(
  { channelId, readThrough, unreadCount, pendingMessageIds }: ChatChannelRequest,
  options: NotificationAdapterAccess,
  observe: (history: ChatChannelHistory) => void
) {
  const seen = new Set<number>();
  let messages: ChatHistoryMessage[] = [];
  let eligible = 0;
  let position: ChatMessagePosition | undefined;
  for (let page = 0; page < CHAT_HISTORY_PAGE_LIMIT; page++) {
    const history = await fetchChatMessages(channelId, options, { position, background: true });
    if (options.signal?.aborted) throw new RequestCanceledError();
    const validated = history.messages.map((value) => {
      const { value: row, ...message } = chatHistoryMessage(value, channelId);
      if (row.deleted_at) return { ...message, status: 'deleted' as const };
      if (message.id <= readThrough) return { ...message, status: 'read' as const };
      const sender = isRecord(row.user) ? chatSender(row.user, options) : undefined;
      if (sender?.mine === undefined) throw notificationPageError('partial');
      return { ...message, status: sender.mine ? ('self' as const) : ('unread' as const) };
    });
    const unique = validated.filter(({ id }) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    const anchor = validated[0]?.id;
    if (history.canLoadMorePast && (!anchor || !unique.length)) {
      throw notificationPageError('partial');
    }
    messages = [...unique, ...messages];
    eligible += unique.filter(({ status }) => status === 'unread').length;
    const reachedReadThrough =
      readThrough > 0 &&
      unreadCount !== undefined &&
      eligible >= unreadCount &&
      pendingMessageIds.every((id) => seen.has(id)) &&
      validated.some(({ id }) => id <= readThrough);
    const coverage = !history.canLoadMorePast
      ? 'complete'
      : reachedReadThrough || page + 1 === CHAT_HISTORY_PAGE_LIMIT
        ? 'bounded'
        : 'interrupted';
    observe({ messages, coverage });
    if (coverage !== 'interrupted' || !anchor) return;
    position = { targetId: String(anchor), direction: 'past' };
  }
}

function fetchChatThreadMessages(
  channelId: string,
  threadId: string,
  params: Record<string, string | number>,
  options: NotificationAdapterAccess
) {
  return fetchLinuxDoJson<Record<string, unknown>>(
    '/chat/api/channels/' + channelId + '/threads/' + threadId + '/messages',
    params,
    { ...readOptions(options), browserFetchIntent: { owner: 'account', priority: 'background' } },
    { requireObject: true }
  );
}

async function readChatThreadTail(
  { channelId, threadId, cursor: initialCursor }: ChatThreadRequest,
  options: NotificationAdapterAccess,
  observe: (tail: ChatThreadTail) => void
) {
  const seen = new Set(initialCursor === undefined ? [] : [initialCursor]);
  const messages: { id: number; createdAtMs?: number }[] = [];
  let cursor = initialCursor;
  for (let page = 0; page < CHAT_HISTORY_PAGE_LIMIT; page++) {
    const data = await fetchChatThreadMessages(
      channelId,
      threadId,
      {
        ...(cursor === undefined ? { fetch_from_last_message: 'true' } : { target_message_id: cursor }),
        direction: 'future',
        page_size: CHAT_HISTORY_PAGE_SIZE
      },
      options
    ).catch((error: unknown) => {
      if (
        page !== 0 ||
        initialCursor === undefined ||
        options.signal?.aborted ||
        !isRecord(error) ||
        error.status !== 404
      )
        throw error;
      return undefined;
    });
    if (options.signal?.aborted) throw new RequestCanceledError();
    if (data === undefined) {
      cursor = undefined;
      seen.clear();
      continue;
    }
    if (!Array.isArray(data.messages) || !isRecord(data.meta) || typeof data.meta.can_load_more_future !== 'boolean') {
      throw notificationPageError('partial');
    }

    const validated = data.messages.map((value) => chatHistoryMessage(value, channelId, threadId));
    const newestUnseen = validated
      .filter(({ id }) => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      })
      .at(-1)?.id;
    if (data.meta.can_load_more_future && newestUnseen === undefined) throw notificationPageError('partial');
    if (!validated.length && cursor === undefined) throw notificationPageError('partial');
    messages.push(...validated.map(({ id, createdAtMs }) => ({ id, createdAtMs })));
    const anchor = chatHistoryAnchor(messages);
    if (newestUnseen === undefined || !data.meta.can_load_more_future) {
      observe({ anchor, progress: { kind: 'complete' } });
      return;
    }
    cursor = newestUnseen;
    observe({ anchor, progress: { kind: 'continue', cursor } });
  }
}

async function confirmChatThread(
  { channelId, threadId, messageId }: ChatThreadTarget,
  options: NotificationAdapterAccess
): Promise<ChatThreadConfirmation> {
  const data = await fetchChatThreadMessages(channelId, threadId, { target_message_id: messageId }, options);
  if (!Array.isArray(data.messages)) throw notificationPageError('partial');
  const messages = data.messages.map((message) => chatHistoryMessage(message, channelId, threadId));
  const target = messages.find(({ id }) => id === messageId);
  if (!target) throw notificationPageError('partial');
  if (target.value.deleted_at) return { status: 'skip' };
  const sender = isRecord(target.value.user) ? chatSender(target.value.user, options) : undefined;
  if (sender?.mine === undefined) throw notificationPageError('partial');
  return sender.mine
    ? { status: 'skip' }
    : {
        status: 'confirmed',
        createdAtMs: target.createdAtMs,
        order: messages.map(({ id }) => id)
      };
}

const chatDelivery = {
  readDirectory: async (options) => deliveryChatDirectory(await fetchChatDirectory(options)),
  readChannel: readChatChannel,
  readThreadTail: readChatThreadTail,
  confirmThread: confirmChatThread
} satisfies ChatDeliveryReader<NotificationAdapterAccess>;

function runNotificationAction(
  request: DiscourseActionRequest,
  { fetcher, signal, timeoutMs, userAgent }: NotificationAdapterAccess
) {
  return runLinuxDoAction({ request, fetcher, signal, timeoutMs, userAgent });
}

// A second detail can confirm more floors while authentication or the transport
// is preparing. Only an unsent batch can be rebuilt, and each rebuild removes
// at least one floor. A transport failure never re-enters this loop.
async function submitPrivateRead(
  id: string,
  topicTime: number,
  entries: [string, number][],
  confirmedThrough: () => number,
  { fetcher = fetch, signal, timeoutMs, userAgent }: NotificationAdapterAccess
) {
  const csrfToken = await getLinuxDoCsrfToken({ fetcher, signal, timeoutMs, userAgent });
  const superseded = new RequestCanceledError();
  let pending = entries;
  while (pending.length) {
    const through = confirmedThrough();
    pending = pending.filter(([floor]) => Number(floor) > through);
    if (!pending.length) break;
    const first = Math.min(...pending.map(([floor]) => Number(floor)));
    const body = new URLSearchParams({ topic_id: id, topic_time: String(topicTime) });
    for (const [floor, milliseconds] of pending) body.set(`timings[${floor}]`, String(milliseconds));
    try {
      await runLinuxDoAction({
        request: {
          path: '/topics/timings',
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'X-SILENCE-LOGGER': 'true',
            'Discourse-Background': 'true'
          },
          body: body.toString()
        },
        fetcher: withRequestBeforeSend(fetcher, () => {
          if (confirmedThrough() >= first) throw superseded;
        }),
        signal,
        timeoutMs,
        userAgent,
        csrfToken
      });
      return true;
    } catch (error) {
      if (error !== superseded) throw error;
    }
  }
  return false;
}

async function runMarkRead(id: string | undefined, options: NotificationAdapterAccess, chatChannelId?: string) {
  if (id && !/^\d+$/.test(id)) throw new Error('站内消息标识不正确');
  const request: DiscourseActionRequest = chatChannelId
    ? {
        path: `/chat/api/channels/${requireChatChannelId(chatChannelId)}/read`,
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message_id: id })
      }
    : {
        path: '/notifications/mark-read',
        method: 'PUT' as const,
        headers: id ? { 'content-type': 'application/x-www-form-urlencoded' } : ({} as Record<string, string>),
        ...(id ? { body: new URLSearchParams({ id }).toString() } : {})
      };
  const result = await runNotificationAction(request, options);
  if (discourseWriteEvidence(result) === 'success') return { confirmed: true };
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
      ...(hasChat ? [discourseChatCategory, discourseChatConversationsCategory] : []),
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
    if (options.categoryId === discourseChatConversationsCategory.id) return listChatConversations(options);
    const limit = Math.max(1, Math.min(60, options.limit || 30));
    if (options.categoryId === 'messages') {
      const data = await fetchPrivateMessageTopics(options);
      return privateMessagePage(data, options);
    }
    const selectedTypes = await categoryTypes(options.categoryId || 'all', options);
    if (selectedTypes?.size === 0)
      return annotateSourceDiagnosticSummary(
        { items: [], cursor: null, hasMore: false, quality: 'complete' },
        {
          parserVariant: 'discourse-notifications',
          isExpectedEmpty: true
        }
      );
    const position = options.cursor
      ? decodeNotificationCursor(
          new URLSearchParams(/^\d+$/.test(options.cursor) ? { offset: options.cursor } : options.cursor)
        )
      : null;
    if (options.cursor && !position) throw notificationPageError('partial');
    const offset = position && 'offset' in position ? position.offset : 0;
    const serverTypes = selectedTypes && [...selectedTypes.values()].join(',');
    const [{ data, responseDateMs }, chatDirectory] = await Promise.all([
      fetchNotifications(options, limit, position, serverTypes),
      options.categoryId === 'all' && !position
        ? listChatConversations(options).catch((error: unknown) => {
            if (options.signal?.aborted || isCanceledRequest(error)) throw error;
            return null;
          })
        : undefined
    ]);
    const rawRows = notificationRows(data);
    const { items, filteredCount } = parseNotificationRows([rawRows], options, selectedTypes);
    const candidateCount = rawRows.length;
    const validCount = items.length + filteredCount;
    const link = data.load_more_notifications;
    const serverCursor = typeof link === 'string' ? notificationLinkCursor(link) : null;
    const serverOffset = positiveInteger(serverCursor);
    const nextOffset = serverOffset && serverOffset > offset ? serverOffset : offset + rawRows.length;
    const total = Number(data.total_rows_notifications ?? data.total_rows ?? NaN);
    const hasLegacyPage =
      nextOffset > offset &&
      (Number.isSafeInteger(total) && total >= 0
        ? total > nextOffset
        : rawRows.length > 0 && (serverOffset !== undefined || link === true));
    const repeatedCursor = serverCursor !== null && serverCursor === options.cursor;
    const cursor = repeatedCursor
      ? null
      : serverCursor && !serverOffset
        ? serverCursor
        : hasLegacyPage
          ? String(nextOffset)
          : null;
    const quality =
      repeatedCursor ||
      (typeof link === 'string' && !serverCursor) ||
      (rawRows.length === 0 && (cursor !== null || (Number.isSafeInteger(total) && total > offset)))
        ? 'partial'
        : notificationPageQuality(candidateCount, validCount);
    const page = annotateSourceDiagnosticSummary(
      {
        items,
        cursor,
        hasMore: cursor !== null,
        quality,
        ...(quality === 'complete' && responseDateMs !== undefined ? { responseDateMs } : {})
      },
      {
        parserVariant: 'discourse-notifications',
        candidateCount,
        validCount,
        filteredCount,
        isExpectedEmpty: candidateCount === filteredCount,
        hasDegradation: quality !== 'complete'
      }
    );
    if (chatDirectory === undefined) return page;
    const incomplete = !chatDirectory || chatDirectory.quality !== 'complete';
    return mergeSourceDiagnosticSummaries(
      {
        ...page,
        items: [...page.items, ...(chatDirectory?.items ?? [])],
        ...(incomplete ? { historyNotice: '私聊会话暂时未能完整加载。下拉刷新可重试。' } : {})
      },
      'discourse-notifications',
      [page, chatDirectory],
      {
        partialErrorCount: incomplete ? 1 : 0,
        isExpectedEmpty: !incomplete && candidateCount === filteredCount && chatDirectory.items.length === 0
      }
    );
  },

  async readUnreadSnapshot(options: NotificationSnapshotOptions) {
    const user = await fetchLinuxDoCurrentUser({
      fetcher: options.fetcher,
      linuxDoUserAgent: options.userAgent,
      signal: options.signal,
      timeoutMs: options.timeoutMs
    });
    const expectedUsername = (options.username?.trim() || options.userId).toLowerCase();
    if (user.username.toLowerCase() !== expectedUsername) throw linuxDoAccountRecheckError();
    const counts = groupedUnreadNotifications.safeParse(user.grouped_unread_notifications);
    if (!counts.success) {
      throw new Error('linux.do 未读数量格式不正确');
    }
    const total = Object.values(counts.data).reduce((sum, count) => sum + count, 0);
    if (!Number.isSafeInteger(total)) throw new Error('linux.do 未读数量格式不正确');
    if (total > 0) return { total, checkedAt: new Date().toISOString() };

    const directory = await fetchChatDirectory(options).catch((error: unknown) => {
      if (
        options.signal?.aborted ||
        isCanceledRequest(error) ||
        sourceErrorFromUnknown('linuxdo', error).kind !== 'permission-denied'
      ) {
        throw error;
      }
      return null;
    });
    const chat = directory && chatConversationPage(directory, { ...options, unreadOnly: true });
    const error = chat && notificationPageError(chat.quality);
    if (error) throw error;
    const snapshot = { total: chat?.items.length ?? 0, checkedAt: new Date().toISOString() };
    if (!directory || !options.includeDeliveryRows) return snapshot;
    try {
      return { ...snapshot, deliveryChatDirectory: deliveryChatDirectory(directory) };
    } catch (error) {
      // An invalid membership or read marker prevents delivery reuse, but does not invalidate the badge.
      if (!isRecord(error) || error.reason !== 'invalid_response') throw error;
      return snapshot;
    }
  },

  chatDelivery,

  async loadDetail(item: ForumNotification, options: NotificationAdapterAccess): Promise<NotificationDetail> {
    if (item.target.type === 'chat-channel') {
      const { channelId } = item.target;
      const targetId = item.chatMessageId;
      const history = await chatMessages(channelId, options, targetId ? { targetId } : undefined).catch(
        (error: unknown) => {
          if (!targetId || options.signal?.aborted || !isRecord(error) || error.status !== 404) throw error;
          return chatMessages(channelId, options);
        }
      );
      const messageAnchorId = targetId && history.messages.some(({ id }) => id === targetId) ? targetId : undefined;
      return {
        notification: item,
        title: item.title,
        messages: history.messages,
        ...(messageAnchorId ? { messageAnchorId } : {}),
        messageHistory: {
          olderCursor: history.olderCursor,
          ...(messageAnchorId || history.newerCursor ? { newerCursor: history.newerCursor } : {})
        },
        reply: { format: 'plain-text' }
      };
    }
    if (item.target.type === 'private-conversation') {
      const page = await getLinuxDoConversationPage(item.target.conversationId, readOptions(options));
      const history = conversationMessages(page, options.username);
      return {
        notification: withoutOwnConversationActor(item, options.username),
        title: page.topic.title,
        messages: history.messages,
        messageHistory: { olderCursor: history.olderCursor },
        privatePostIds: page.postIds,
        privateLastReadPostNumber: page.lastReadPostNumber,
        reply: {
          format: 'markdown',
          ...(page.topic.canCreatePost === true ? {} : { disabledReason: '原站未确认当前账号可回复此私信。' })
        },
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
          createdAt: item.createdAt || '',
          isSummaryPlaceholder: true
        }
      };
    }
    if (item.target.type !== 'topic-post') {
      return { notification: item, title: item.title, contentText: item.preview || item.title };
    }
    let contentHtml: string;
    let policy: DiscoursePostPolicy | undefined;
    let whisper: boolean;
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
      if (
        discoursePostId(data.id)?.toString() !== item.target.postId ||
        discoursePostId(data.topic_id)?.toString() !== item.target.topicId
      )
        throw new Error('帖子与站内消息不匹配，请刷新通知');
      const cooked = text(data, 'cooked');
      if (!cooked) throw new Error('站内消息对应的帖子内容未找到');
      contentHtml = sanitizeLinuxDoContentHtml(cooked, undefined);
      whisper = Number(data.post_type) === 4;
      policy = discoursePostPolicy(data);
      author = discourseDisplayName(data) || text(data, 'username') || author;
      createdAt = toIsoString(text(data, 'created_at')) || createdAt;
    } else if (item.target.postNumber) {
      const reply = await getLinuxDoReply(item.target.topicId, item.target.postNumber, readOptions(options));
      contentHtml = reply.contentHtml;
      whisper = reply.postType === 4;
      policy = reply.policy;
      author = reply.author || author;
      createdAt = reply.createdAt || createdAt;
    } else {
      throw new Error('站内消息没有可定位的帖子');
    }
    return {
      notification: item,
      title: item.title,
      contentHtml: (whisper ? '<p><strong>工作人员私语</strong></p>' : '') + contentHtml,
      ...(policy ? { policy } : {}),
      topic: {
        source: 'linuxdo',
        id: item.target.topicId,
        title: item.title,
        author,
        url: item.target.url,
        createdAt,
        isSummaryPlaceholder: true
      }
    };
  },

  async loadEarlierMessages(
    item: ForumNotification,
    cursor: string,
    options: NotificationAdapterAccess
  ): Promise<NotificationMessagePage> {
    if (item.target.type === 'chat-channel') {
      const { messages, olderCursor } = await chatMessages(item.target.channelId, options, {
        targetId: cursor,
        direction: 'past'
      });
      return { messages, olderCursor };
    }
    if (item.target.type !== 'private-conversation') throw new Error('私信会话标识不正确');
    const page = await getLinuxDoConversationPage(item.target.conversationId, {
      ...readOptions(options),
      beforePostId: cursor
    });
    return conversationMessages(page, options.username);
  },

  async loadLaterMessages(item: ForumNotification, cursor: string, options: NotificationAdapterAccess) {
    if (item.target.type !== 'chat-channel') throw new Error('聊天室会话标识不正确');
    const { messages, newerCursor } = await chatMessages(item.target.channelId, options, {
      targetId: cursor,
      direction: 'future'
    });
    return { messages, newerCursor };
  },

  async replyToConversation(
    item: ForumNotification,
    content: string,
    options: NotificationAdapterAccess
  ): Promise<NotificationReplyResult> {
    if (item.target.type === 'chat-thread') return { kind: 'unconfirmed', message: '请前往原站回复讨论串。' };
    if (item.target.type === 'chat-channel') {
      if (!content.trim()) throw new Error('请输入聊天回复');
      const result = await runNotificationAction(
        {
          path: `/chat/${requireChatChannelId(item.target.channelId)}`,
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ message: content }).toString()
        },
        options
      );
      const receipt = discourseChatReplyReceipt(result);
      if (receipt.kind === 'rejected') throw Object.assign(new Error(receipt.message), { serverRejected: true });
      return receipt;
    }
    if (item.target.type !== 'private-conversation') throw new Error('私信会话标识不正确');
    const receipt = await submitLinuxDoReply({ type: 'reply', topicId: item.target.conversationId, content }, options, {
      expectPrivateMessage: true
    });
    if (receipt.kind === 'rejected') throw Object.assign(new Error(receipt.message), { serverRejected: true });
    return receipt;
  },

  async markRead(
    item: ForumNotification,
    detail: NotificationDetail,
    options: NotificationAdapterAccess,
    privateTopicTimings?: Parameters<NotificationAdapter['markRead']>[3]
  ): Promise<NotificationMarkResult> {
    if (item.target.type === 'chat-thread') return { confirmed: false };
    if (item.remoteReadId) return runMarkRead(item.remoteReadId, options);
    if (item.target.type === 'chat-channel') {
      const latest = detail.messages?.at(-1);
      return latest ? runMarkRead(latest.id, options, item.target.channelId) : { confirmed: false };
    }
    const id = privateTopicConversationId(item);
    if (id) {
      const entries = Object.entries(privateTopicTimings?.timings ?? {});
      const topicTime = privateTopicTimings?.topicTime;
      if (
        detail.topic?.id !== id ||
        detail.topic.isPrivateMessage !== true ||
        typeof topicTime !== 'number' ||
        !Number.isSafeInteger(topicTime) ||
        topicTime <= 0 ||
        !entries.length ||
        entries.some(
          ([floor, time]) => !positiveInteger(floor) || !Number.isSafeInteger(time) || time <= 0 || time > topicTime
        )
      )
        return { confirmed: false, message: '需要先阅读可见的私信楼层' };
      const readTarget = () =>
        readLinuxDoReplyTarget(id, { ...readOptions(options), expectPrivateMessage: true }, false);
      const observedFloor = Math.max(...entries.map(([floor]) => Number(floor)));
      let reading = await readTarget();
      const initial = linuxDoPrivateReadFloor(reading.last_read_post_number);
      let confirmed = initial ?? 0;
      const confirmedThrough = () => {
        confirmed = Math.max(confirmed, privateTopicTimings?.reconcileProgress?.(confirmed) ?? 0);
        return confirmed;
      };
      if (
        confirmedThrough() < observedFloor &&
        (await submitPrivateRead(id, topicTime, entries, confirmedThrough, options))
      ) {
        reading = await readTarget();
      }
      const readback = linuxDoPrivateReadFloor(reading.last_read_post_number);
      const lastRead = Math.max(confirmedThrough(), readback ?? 0);
      return {
        confirmed: lastRead >= observedFloor,
        privateLastReadPostNumber: lastRead || (readback ?? initial),
        remainingUnread:
          (positiveInteger(reading.highest_post_number) ?? 0) > lastRead ||
          (positiveInteger(reading.unread_posts) ?? 0) > 0
      };
    }
    return runMarkRead(item.id, options);
  },

  async markAllRead(options: NotificationAdapterAccess): Promise<NotificationMarkResult> {
    return runMarkRead(undefined, options);
  }
} satisfies NotificationAdapter;
