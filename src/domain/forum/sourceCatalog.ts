import { isForumHost } from './topicLinkIdentity.cjs';

export type TopicActionCapability =
  | 'create-topic'
  | 'reply'
  | 'like'
  | 'boost'
  | 'bookmark'
  | 'edit-topic'
  | 'edit-reply'
  | 'delete-topic'
  | 'delete-reply'
  | 'vote'
  | 'manage-poll'
  | 'upload'
  | 'pay';

export const sourceCatalog = {
  v2ex: {
    baseUrl: 'https://www.v2ex.com',
    label: 'V2EX',
    family: 'v2ex',
    feedFilter: 'v2ex',
    managedSession: false,
    notifications: false,
    searchFilter: 'v2ex',
    replyLookup: 'local',
    topicActions: [],
    sortOrder: 3
  },
  linuxdo: {
    baseUrl: 'https://linux.do',
    label: 'linux.do',
    family: 'discourse',
    feedFilter: 'discourse',
    managedSession: true,
    notifications: true,
    searchFilter: 'discourse',
    replyLookup: 'remote',
    topicActions: [
      'create-topic',
      'reply',
      'like',
      'boost',
      'bookmark',
      'edit-topic',
      'edit-reply',
      'delete-reply',
      'vote',
      'upload'
    ],
    sortOrder: 2
  },
  nodeseek: {
    baseUrl: 'https://www.nodeseek.com',
    label: 'NodeSeek',
    family: 'nodeseek',
    feedFilter: 'nodeseek',
    managedSession: true,
    notifications: true,
    searchFilter: 'nodeseek',
    replyLookup: 'local',
    topicActions: [
      'create-topic',
      'reply',
      'like',
      'bookmark',
      'edit-topic',
      'edit-reply',
      'vote',
      'manage-poll',
      'upload',
      'pay'
    ],
    sortOrder: 1
  },
  yaohuo: {
    baseUrl: 'https://www.yaohuo.me',
    label: '妖火',
    family: 'yaohuo',
    feedFilter: 'none',
    managedSession: true,
    notifications: true,
    searchFilter: 'yaohuo',
    replyLookup: 'local',
    topicActions: ['create-topic', 'reply', 'bookmark', 'edit-topic', 'delete-topic', 'delete-reply', 'vote', 'upload'],
    sortOrder: 4
  }
} as const;

export type Source = keyof typeof sourceCatalog;

type TopicCreationSite = {
  [Site in Source]: 'create-topic' extends (typeof sourceCatalog)[Site]['topicActions'][number] ? Site : never;
}[Source];

export function isTopicCreationSource(source: string): source is TopicCreationSite {
  return sourceValues.some((site) => site === source && sourceSupportsTopicAction(site, 'create-topic'));
}

export function supportsRemoteReply(source: Source) {
  return sourceCatalog[source].replyLookup === 'remote';
}

export type DiscourseSource = {
  [Site in Source]: (typeof sourceCatalog)[Site]['family'] extends 'discourse' ? Site : never;
}[Source];
export type FeedFilterSource = {
  [Site in Source]: (typeof sourceCatalog)[Site]['feedFilter'] extends 'none' ? never : Site;
}[Source];
export type SessionSource = {
  [Site in Source]: (typeof sourceCatalog)[Site]['managedSession'] extends true ? Site : never;
}[Source];
export type NotificationSource = {
  [Site in Source]: (typeof sourceCatalog)[Site]['notifications'] extends true ? Site : never;
}[Source];

export const sourceValues = (Object.keys(sourceCatalog) as Source[]).sort(
  (left, right) => sourceCatalog[left].sortOrder - sourceCatalog[right].sortOrder
);

export function sourcesInCatalogOrder(sources: readonly Source[]) {
  return sourceValues.filter((source) => sources.includes(source));
}

const forumHosts = sourceValues.map((source) => ({
  source,
  rootHost: new URL(sourceCatalog[source].baseUrl).hostname.replace(/^www\./, '')
}));

export function sourceForForumHost(hostname: string): Source | null {
  return forumHosts.find(({ rootHost }) => isForumHost(hostname, rootHost))?.source ?? null;
}

export const sessionSources = sourceValues.filter(
  (source): source is SessionSource => sourceCatalog[source].managedSession
);

export const notificationSources = sourceValues.filter(
  (source): source is NotificationSource => sourceCatalog[source].notifications
);

export function isDiscourseSource(source: Source | null | undefined): source is DiscourseSource {
  return Boolean(source && sourceCatalog[source].family === 'discourse');
}

export function isFeedFilterSource(source: Source | null | undefined): source is FeedFilterSource {
  return Boolean(source && sourceCatalog[source].feedFilter !== 'none');
}

export function isSessionSource(source: Source | null | undefined): source is SessionSource {
  return Boolean(source && sourceCatalog[source].managedSession);
}

export function isNotificationSource(source: Source | null | undefined): source is NotificationSource {
  return Boolean(source && sourceCatalog[source].notifications);
}

export { isNodeSeekHost } from './topicLinkIdentity.cjs';

export function sourceSupportsTopicAction(source: Source | null | undefined, action: TopicActionCapability) {
  return Boolean(source && (sourceCatalog[source].topicActions as readonly TopicActionCapability[]).includes(action));
}
