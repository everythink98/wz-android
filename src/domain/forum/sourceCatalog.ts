import { roots } from './topicLinkIdentity.cjs';
export { sourceForForumHost, isNodeSeekHost } from './topicLinkIdentity.cjs';

// 站点可以贡献公开阅读，但登录、消息和每种写权限分别声明。
export const sourceCatalog = {
  v2ex: {
    profilePath: '/member/',
    baseUrl: `https://www.${roots.v2ex}`,
    label: 'V2EX',
    family: 'v2ex',
    feedFilter: 'v2ex',
    sortOrder: 3,
    managedSession: false,
    notifications: false,
    replyLookup: 'local',
    topicActions: []
  },
  linuxdo: {
    profilePath: '/u/',
    baseUrl: `https://${roots.linuxdo}`,
    label: 'linux.do',
    family: 'discourse',
    feedFilter: 'discourse',
    sortOrder: 2,
    verificationHosts: ['cdk.linux.do', 'connect.linux.do'],
    cookieHosts: ['www.linux.do', 'connect.linux.do', 'cdk.linux.do', 'credit.linux.do'],
    managedSession: true,
    notifications: true,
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
    ]
  },
  nodeseek: {
    profilePath: '/space/',
    baseUrl: `https://www.${roots.nodeseek}`,
    label: 'NodeSeek',
    family: 'nodeseek',
    feedFilter: 'nodeseek',
    sortOrder: 1,
    verificationHosts: [roots.nodeseek],
    cookieHosts: [roots.nodeseek],
    managedSession: true,
    notifications: true,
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
    ]
  },
  yaohuo: {
    profilePath: '/bbs/userinfo.aspx?touserid=',
    baseUrl: `https://www.${roots.yaohuo}`,
    label: '妖火',
    family: 'yaohuo',
    feedFilter: 'none',
    sortOrder: 4,
    verificationHosts: [roots.yaohuo],
    cookieHosts: [roots.yaohuo],
    managedSession: true,
    notifications: true,
    replyLookup: 'local',
    topicActions: ['create-topic', 'reply', 'bookmark', 'edit-topic', 'delete-topic', 'delete-reply', 'vote', 'upload']
  }
} as const satisfies Record<keyof typeof roots, object>;
type Catalog = typeof sourceCatalog;
export type Source = keyof Catalog;
type Where<T> = { [S in Source]: Catalog[S] extends T ? S : never }[Source];
export type TopicActionCapability = Catalog[Source]['topicActions'][number];
export type SessionSource = Where<{ managedSession: true }>;
export type NotificationSource = Where<{ notifications: true }>;
export type DiscourseSource = Where<{ family: 'discourse' }>;
export type FeedFilterSource = Exclude<Source, Where<{ feedFilter: 'none' }>>;
type Creator = { [S in Source]: 'create-topic' extends Catalog[S]['topicActions'][number] ? S : never }[Source];
type Candidate = Source | null | undefined;

export function forumUserUrl(source: Source, id: string) {
  const site = sourceCatalog[source];
  return site.baseUrl + site.profilePath + encodeURIComponent(id);
}

export function isSessionSource(source: Candidate): source is SessionSource {
  return !!source && sourceCatalog[source].managedSession;
}
export function isNotificationSource(source: Candidate): source is NotificationSource {
  return !!source && sourceCatalog[source].notifications;
}
export function isDiscourseSource(source: Candidate): source is DiscourseSource {
  return !!source && sourceCatalog[source].family === 'discourse';
}
export function isFeedFilterSource(source: Candidate): source is FeedFilterSource {
  return !!source && sourceCatalog[source].feedFilter !== 'none';
}
export function supportsRemoteReply(source: Source) {
  return sourceCatalog[source].replyLookup === 'remote';
}
export function sourceSupportsTopicAction(source: Candidate, action: TopicActionCapability) {
  return !!source && sourceCatalog[source].topicActions.some((value) => value === action);
}
export function supportsTopicEditing(source: Source, isPrivateMessage?: boolean) {
  return sourceSupportsTopicAction(source, 'edit-topic') && !(source === 'linuxdo' && isPrivateMessage);
}
export function isTopicCreationSource(source: string): source is Creator {
  return Object.hasOwn(sourceCatalog, source) && sourceSupportsTopicAction(source as Source, 'create-topic');
}
export const defaultSourceOrder: readonly Source[] = Object.keys(sourceCatalog) as Source[];
export const sourceValues = [...defaultSourceOrder].sort(
  (a, b) => sourceCatalog[a].sortOrder - sourceCatalog[b].sortOrder
);
export const sessionSources = sourceValues.filter(isSessionSource);
export const notificationSources = sourceValues.filter(isNotificationSource);
export const topicCreationSources = sourceValues.filter(isTopicCreationSource);
export function sourcesInCatalogOrder(sources: readonly Source[]) {
  return sourceValues.filter((site) => sources.includes(site));
}
