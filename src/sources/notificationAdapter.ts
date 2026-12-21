import type {
  ForumNotification,
  NotificationCategory,
  NotificationDetail,
  NotificationLaterMessagePage,
  NotificationMarkResult,
  NotificationMessagePage,
  NotificationPage,
  NotificationReplyResult,
  NotificationUnreadSnapshot,
  PrivateTopicTimings
} from '@/domain/notifications/models';
import type { ChatDeliveryReader } from '@/domain/notifications/chatDelivery';
import type { Fetcher, RequestOptions } from '@/platform/network/request';
import type { NodeSeekNotificationSearchIncomplete } from '@/domain/forum/replySearchContinuation';

export interface NotificationAdapterAccess extends RequestOptions {
  fetcher: Fetcher;
  identityKey: string;
  userId: string;
  username?: string;
  userAgent?: string;
  nodeSeekScan?: NodeSeekNotificationSearchIncomplete;
}

export type NotificationListOptions = NotificationAdapterAccess & {
  categoryId?: string;
  cursor?: string | null;
  limit?: number;
  unreadOnly?: boolean;
};

export type NotificationSnapshotOptions = NotificationAdapterAccess & { includeDeliveryRows?: boolean };

export interface NotificationAdapter {
  getCategories(options: NotificationAdapterAccess): Promise<readonly NotificationCategory[]>;
  listPage(options: NotificationListOptions): Promise<NotificationPage>;
  readUnreadSnapshot(options: NotificationSnapshotOptions): Promise<NotificationUnreadSnapshot>;
  chatDelivery?: ChatDeliveryReader<NotificationAdapterAccess>;
  loadDetail(item: ForumNotification, options: NotificationAdapterAccess): Promise<NotificationDetail>;
  loadEarlierMessages?(
    item: ForumNotification,
    cursor: string,
    options: NotificationAdapterAccess
  ): Promise<NotificationMessagePage>;
  loadLaterMessages?(
    item: ForumNotification,
    cursor: string,
    options: NotificationAdapterAccess
  ): Promise<NotificationLaterMessagePage>;
  replyToConversation(
    item: ForumNotification,
    content: string,
    options: NotificationAdapterAccess
  ): Promise<NotificationReplyResult>;
  markRead(
    item: ForumNotification,
    detail: NotificationDetail,
    options: NotificationAdapterAccess,
    privateTopicTimings?: PrivateTopicTimings & { reconcileProgress?(floor: number): number }
  ): Promise<NotificationMarkResult>;
  markAllRead?(options: NotificationAdapterAccess): Promise<NotificationMarkResult>;
}
