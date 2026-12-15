/* eslint-disable @typescript-eslint/no-require-imports -- Defer adapter evaluation across Metro, Jest, and Vitest. */
import type { NotificationAdapter, NotificationAdapterAccess } from './notificationAdapter';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { ChatDeliveryReader } from '@/domain/notifications/chatDelivery';
import { lazyModule } from './readAggregation';

function lazyAdapter<M, K extends keyof M>(sync: () => unknown, asyncLoad: () => Promise<M>, key: K) {
  const load = lazyModule(sync, asyncLoad);
  let pending: Promise<M[K]> | undefined;
  return () => (pending ??= load().then((mod) => mod[key]));
}

const loadLinuxDo = lazyAdapter(
  () => require('./discourseNotifications'),
  () => import('./discourseNotifications'),
  'linuxDoNotificationAdapter'
);
const loadNodeSeek = lazyAdapter(
  () => require('@/sources/nodeseek/notifications'),
  () => import('@/sources/nodeseek/notifications'),
  'nodeSeekNotificationAdapter'
);
const loadYaohuo = lazyAdapter(
  () => require('@/sources/yaohuo/notifications'),
  () => import('@/sources/yaohuo/notifications'),
  'yaohuoNotificationAdapter'
);

type AsyncMethod = (...args: never[]) => Promise<unknown>;

function forward<T, K extends keyof T>(
  load: () => Promise<T>,
  key: K
): NonNullable<T[K]> extends AsyncMethod ? NonNullable<T[K]> : never {
  return (async (...args: unknown[]) => {
    const target = await load();
    return (target[key] as (...params: unknown[]) => Promise<unknown>).apply(target, args);
  }) as NonNullable<T[K]> extends AsyncMethod ? NonNullable<T[K]> : never;
}

function lazyBaseAdapter(load: () => Promise<NotificationAdapter>) {
  return {
    getCategories: forward(load, 'getCategories'),
    listPage: forward(load, 'listPage'),
    readUnreadSnapshot: forward(load, 'readUnreadSnapshot'),
    loadDetail: forward(load, 'loadDetail'),
    replyToConversation: forward(load, 'replyToConversation'),
    markRead: forward(load, 'markRead')
  };
}

const loadLinuxDoChat = () => loadLinuxDo().then((adapter) => adapter.chatDelivery!);

export const notificationAdapters = {
  nodeseek: {
    ...lazyBaseAdapter(loadNodeSeek),
    markAllRead: forward(loadNodeSeek, 'markAllRead')
  },
  linuxdo: {
    ...lazyBaseAdapter(loadLinuxDo),
    chatDelivery: {
      readDirectory: forward(loadLinuxDoChat, 'readDirectory'),
      readChannel: forward(loadLinuxDoChat, 'readChannel'),
      readThreadTail: forward(loadLinuxDoChat, 'readThreadTail'),
      confirmThread: forward(loadLinuxDoChat, 'confirmThread')
    } satisfies ChatDeliveryReader<NotificationAdapterAccess>,
    loadEarlierMessages: forward(loadLinuxDo, 'loadEarlierMessages'),
    loadLaterMessages: forward(loadLinuxDo, 'loadLaterMessages'),
    markAllRead: forward(loadLinuxDo, 'markAllRead')
  },
  yaohuo: {
    ...lazyBaseAdapter(loadYaohuo),
    loadEarlierMessages: forward(loadYaohuo, 'loadEarlierMessages'),
    loadLaterMessages: forward(loadYaohuo, 'loadLaterMessages')
  }
} satisfies Record<NotificationSource, NotificationAdapter>;
