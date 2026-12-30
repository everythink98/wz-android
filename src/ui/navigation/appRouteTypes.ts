import type { StoreEntry } from '@/domain/store/store';
import type { NavigatorScreenParams } from '@react-navigation/native';
import type { TopicLocationTarget, Topic, UserReference, UserActivityTab } from '@/domain/forum/models';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { ForumNotification } from '@/domain/notifications/models';
import type { TopicComposerIntent } from '@/domain/forum/topicComposer';
import type { NodeSeekCreditCurrency } from '@/domain/forum/accountData';
import type { LibraryTab } from '@/domain/forum/feed';

export type NotificationOpenGuard = {
  isCurrent: (receipt: string) => boolean;
  blocked: (receipt: string) => void;
};

export type MainTabParamList = {
  feed: undefined;
  search: undefined;
  more: { intent?: 'manage-content-sources' } | undefined;
  notifications: { source?: NotificationSource; openReceiptId?: string } | undefined;
};

export type RootStackParamList = {
  MainTabs: NavigatorScreenParams<MainTabParamList> | undefined;
  Library: { initialTab?: LibraryTab } | undefined;
  NotificationDetail: { notification: ForumNotification; identityKey: string };
  NotificationSettings: undefined;
  Topic: { topic: Topic; location?: TopicLocationTarget; locationRequestId?: number };
  TopicComposer: TopicComposerIntent;
  ReadingSettings: undefined;
  NetworkSettings: { page: 'proxies'; intent: 'manage' | 'enable' } | { page: 'log' } | undefined;
  NodeSeekCredits: { userId: string; currency?: NodeSeekCreditCurrency };
  LinuxDoStore: StoreEntry;
  LinuxDoCredit: { userId: string };
  User: { user: UserReference; initialTab?: UserActivityTab };
};
