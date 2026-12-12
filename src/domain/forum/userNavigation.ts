import type { Reply, Source, Topic, TopicDetail, UserReference } from './models';
import { accessRequirementLevelValue, accessRequirementSpecificity } from './presentation';
import { parseForumUserLink } from './links';
import { textContentFromHtml } from './html';
import { accessRequirementFromNoticeText } from './accessRequirements';
import { sourceCatalog } from './sourceCatalog';

export function nodeSeekUserIdFromValue(value?: string) {
  const text = String(value || '').trim();
  return text.match(/(?:^|\/)space\/(\d+)(?:[/?#]|$)/)?.[1] || (/^\d+$/.test(text) ? text : '');
}

export function nodeSeekAuthorId(authorId?: string, authorUrl?: string) {
  return nodeSeekUserIdFromValue(authorId) || nodeSeekUserIdFromValue(authorUrl);
}

function userIdentity(id?: string, username?: string) {
  if (!id) return username ? { username } : null;
  return username ? { id, username } : { id };
}

export function normalizeUserReference(user: UserReference): UserReference | null {
  const username = user.username?.trim() || undefined;
  const id = user.source === 'nodeseek' ? nodeSeekAuthorId(user.id, user.url) : user.id?.trim() || username;
  const identity = userIdentity(id, username);
  if (!identity) return null;
  return {
    source: user.source,
    ...identity,
    displayName: user.displayName,
    avatar: user.avatar,
    url: user.url || ''
  };
}

const profileUrls: Partial<Record<Source, string>> = {
  linuxdo: `${sourceCatalog.linuxdo.baseUrl}/u/`,
  nodeseek: `${sourceCatalog.nodeseek.baseUrl}/member?t=`,
  v2ex: `${sourceCatalog.v2ex.baseUrl}/member/`
};

export function userReferenceFromUsername(source: Source, value: string, displayName = value): UserReference | null {
  const username = value.trim();
  if (!username) return null;
  return {
    source,
    ...(source === 'nodeseek' ? {} : { id: username }),
    username,
    displayName,
    url: `${profileUrls[source] || ''}${encodeURIComponent(username)}`
  };
}

function detailContentLooksRestricted(topic: Topic | TopicDetail) {
  if (!('contentHtml' in topic)) {
    return false;
  }
  const text = textContentFromHtml(topic.contentHtml).replace(/\s+/g, ' ').trim();
  if (!text) {
    return false;
  }
  return Boolean(accessRequirementFromNoticeText(text, { requireStart: true }));
}

export function shouldUseFallbackAccessRequirement(topic: Topic | TopicDetail, fallback: Topic) {
  if (!fallback.accessRequirement) {
    return false;
  }
  if (!topic.accessRequirement) {
    if ('contentHtml' in topic && String(topic.contentHtml || '').trim()) {
      return detailContentLooksRestricted(topic);
    }
    return true;
  }
  if (topic.accessRequirement.type === 'level' && fallback.accessRequirement.type === 'level') {
    return (
      !accessRequirementLevelValue(topic.accessRequirement) &&
      Boolean(accessRequirementLevelValue(fallback.accessRequirement))
    );
  }
  return (
    accessRequirementSpecificity(fallback.accessRequirement) > accessRequirementSpecificity(topic.accessRequirement)
  );
}

export function yaohuoProfileName(value: unknown) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length <= 32 ? text : '';
}

function v2exAvatarSizeKey(uri: string) {
  if (uri.startsWith('https://cdn.v2ex.com/gravatar/')) return uri.replace(/([?&])s=\d+(?=&|$)/, '$1s=73');
  return uri.replace(
    /^(https:\/\/cdn\.v2ex\.com\/avatar\/[^?#]+)_(?:xlarge|normal|mini)\.png(?=[?#]|$)/,
    '$1_large.png'
  );
}

export function topicWithAuthorFallback<T extends Topic | TopicDetail>(
  topic: T | null,
  fallback?: Topic | null
): T | null {
  if (!topic || !fallback || fallback.source !== topic.source || fallback.id !== topic.id) return topic;

  const useAccess = shouldUseFallbackAccessRequirement(topic, fallback);
  const restricted = Boolean(topic.accessRequirement && topic.title === '受限帖子');
  const nodeSeek = topic.source === 'nodeseek';
  const authorId = nodeSeek && !topic.authorId ? nodeSeekAuthorId(fallback.authorId, fallback.authorUrl) : '';
  const reuseAvatar =
    topic.source === 'v2ex' &&
    topic.author &&
    topic.author === fallback.author &&
    topic.authorAvatar &&
    fallback.authorAvatar &&
    topic.authorAvatar !== fallback.authorAvatar &&
    v2exAvatarSizeKey(topic.authorAvatar) === v2exAvatarSizeKey(fallback.authorAvatar);

  if (!useAccess && !restricted && !authorId && !reuseAvatar) return topic;
  const result = { ...topic };
  if (useAccess) result.accessRequirement = fallback.accessRequirement;
  if (restricted) {
    result.title = fallback.title || topic.title;
    result.author = fallback.author || topic.author;
    result.authorLevelLabel = fallback.authorLevelLabel || topic.authorLevelLabel;
    result.categoryId = fallback.categoryId || topic.categoryId;
    result.category = fallback.category || topic.category;
  }
  if (nodeSeek && (restricted || authorId)) {
    if (!restricted) result.author = topic.author || fallback.author;
    result.authorId = authorId || topic.authorId;
    result.authorAvatar = topic.authorAvatar || fallback.authorAvatar;
    result.authorLevelLabel = topic.authorLevelLabel || fallback.authorLevelLabel;
    result.authorUrl = topic.authorUrl || fallback.authorUrl;
  } else if (reuseAvatar) result.authorAvatar = fallback.authorAvatar;
  return result;
}

function authorReference(
  source: Source,
  { author, authorId, authorUrl, authorAvatar }: Pick<Reply, 'author' | 'authorId' | 'authorUrl' | 'authorAvatar'>
): UserReference | null {
  if (source === 'linuxdo') {
    const linked = authorUrl ? parseForumUserLink(authorUrl) : null;
    const username = authorId?.trim() || (linked?.source === source ? linked.username : undefined);
    const reference = username ? userReferenceFromUsername(source, username, author || username) : null;
    if (!reference) return null;
    return { ...reference, avatar: authorAvatar, url: linked?.source === source ? linked.url : reference.url };
  }
  if (source === 'yaohuo' && !/^[1-9]\d*$/.test(authorId || '')) return null;
  const username = author?.trim() || undefined;
  const id = source === 'nodeseek' ? nodeSeekAuthorId(authorId, authorUrl) : authorId || username;
  const identity = userIdentity(id, username);
  if (!identity) return null;
  let url = authorUrl || '';
  if (!url && source === 'nodeseek') {
    url = id
      ? `${sourceCatalog.nodeseek.baseUrl}/space/${id}`
      : `${profileUrls.nodeseek}${encodeURIComponent(username || '')}`;
  }
  return { source, ...identity, displayName: username, avatar: authorAvatar, url };
}

export function userFromTopic(topic: Topic | TopicDetail) {
  return authorReference(topic.source, topic);
}

export function userFromReply(reply: Reply, source?: Source) {
  return source ? authorReference(source, reply) : null;
}
