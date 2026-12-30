import type { ReplyWriteReceipt } from '@/domain/forum/replyReceipt';
import type { Topic } from '@/domain/forum/models';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';

type NotificationKind = 'mention' | 'reply' | 'private-message' | 'chat' | 'reaction' | 'system' | 'other';

export interface NotificationCategory {
  id: string;
  label: string;
}

type NotificationTarget =
  | { type: 'topic'; topicId: string; url: string }
  | ({ type: 'topic-post'; topicId: string; url: string } & (
      { postId: string; postNumber?: number } | { postId?: string; postNumber: number }
    ))
  | { type: 'private-conversation'; conversationId: string }
  | { type: 'chat-channel'; channelType?: 'direct' | 'public'; channelId: string }
  | { type: 'chat-thread'; channelId?: string; threadId?: string }
  | { type: 'message-detail'; messageId: string; url: string }
  | { type: 'information' };

export interface ForumNotification {
  source: NotificationSource;
  id: string;
  kind: NotificationKind;
  actor: {
    id?: string;
    name: string;
    avatarUrl?: string;
  };
  title: string;
  preview?: string;
  createdAt: string | null;
  displayTime?: string;
  unread: boolean;
  /** An incomplete conversation row is visible but cannot count as an unread delivery. */
  readStatusUnknown?: true;
  target: NotificationTarget;
  remoteGroup?: string;
  remoteCursor?: string;
  remoteReadId?: string;
  chatMessageId?: string;
  chatNotification?: true;
}

export interface NotificationPage {
  quality: 'complete' | 'partial' | 'invalid';
  items: ForumNotification[];
  cursor: string | null;
  hasMore: boolean;
  responseDateMs?: number;
  historyNotice?: string;
}

export type NotificationDeliveryRow = Pick<
  ForumNotification,
  'source' | 'id' | 'kind' | 'unread' | 'createdAt' | 'chatMessageId' | 'chatNotification'
> & {
  actor: Pick<ForumNotification['actor'], 'name'>;
  chatChannelId?: string;
  chatThreadId?: string;
  chatTargetKind?: 'channel' | 'thread';
};

export interface ChatChannel {
  channelId: string;
  head?: { id: number; createdAtMs?: number };
  unreadCount?: number;
  threadActivity: boolean;
  muted: boolean;
  readThrough?: number;
  isRead: boolean;
}

export interface ChatThread {
  channelId: string;
  threadId: string;
  lastReplyCreatedAtMs?: number;
}

export interface ChatDirectory {
  channels: ChatChannel[];
  unreadThreads: ChatThread[];
  responseDateMs?: number;
}

export type NotificationUnreadSnapshot = ({ total: number; hasUnread?: never } | { total?: never; hasUnread: true }) & {
  checkedAt: string;
  deliveryRows?: readonly NotificationDeliveryRow[];
  deliveryChatDirectory?: ChatDirectory;
};

export interface NotificationMessage {
  id: string;
  postNumber?: number;
  author: string;
  contentHtml?: string;
  contentText?: string;
  createdAt: string | null;
  mine?: boolean;
}

export interface NotificationMessagePage {
  messages: NotificationMessage[];
  olderCursor: string | null;
}

export interface NotificationLaterMessagePage {
  messages: NotificationMessage[];
  newerCursor: string | null;
}

export interface NotificationDetail {
  policy?: DiscoursePostPolicy;
  notification: ForumNotification;
  title: string;
  contentHtml?: string;
  contentText?: string;
  messages?: NotificationMessage[];
  messageAnchorId?: NotificationMessage['id'];
  messageHistory?: { olderCursor: string | null; newerCursor?: string | null };
  reply?: {
    format: 'markdown' | 'plain-text';
    disabledReason?: string;
    maxLength?: number;
  };
  historyNotice?: string;
  topic?: Topic;
  /** Page where this comment was found. The topic reader must still match its ID. */
  replyPageHint?: number;
  unreadMessageIds?: string[];
  /** Incoming messages that require another read before they can settle a receipt. */
  unknownReadMessageIds?: string[];
  /** All IDs in the private topic stream, including posts outside the returned window. */
  privatePostIds?: ReadonlySet<number>;
  privateLastReadPostNumber?: number;
}

export type PrivateTopicTimings = { topicTime: number; timings: Readonly<Record<number, number>> };

export interface NotificationMarkResult {
  confirmed: boolean;
  message?: string;
  remainingUnread?: boolean;
  privateLastReadPostNumber?: number;
}

export type NotificationReplyResult = Exclude<ReplyWriteReceipt, { kind: 'rejected' }>;
