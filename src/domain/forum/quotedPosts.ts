import type { HTMLElement } from 'node-html-parser';
import type { QuotedPostMetadata, QuotedPostReference, Reply, Source, Topic, TopicDetail } from './models';
import { isDiscourseSource, sourceCatalog, type DiscourseSource } from './sourceCatalog';
import { parseForumTopicLink, parseForumUserLink } from './links';
import { absoluteUrl, createForumTextIndex, textContentFromHtml } from './html';

export interface ToggleTopicBodyQuoteOptions {
  instanceKey: string;
  prefetch?: 'author' | 'accepted-answer';
  reference: QuotedPostReference;
  quotedPost?: Reply;
}

export interface ToggleReplyQuoteOptions {
  replyKey: string;
  reference: QuotedPostReference;
  occurrence?: number;
  quotedReply?: Reply;
}

const MAX_QUOTED_POST_PREVIEW_CHARACTERS = 320;

export function topicForQuotedPost(quote: QuotedPostMetadata, baseUrl?: string): Topic | null {
  const { source, topicId } = quote.reference;
  const url =
    quote.topicUrl ||
    (isDiscourseSource(source) && /^\d+$/.test(topicId) ? `${sourceCatalog[source].baseUrl}/t/${topicId}` : undefined);
  if (!url) return null;
  const topic = parseForumTopicLink(url, baseUrl);
  return topic?.source === source && topic.id === topicId
    ? { ...topic, ...(quote.topicTitle ? { title: quote.topicTitle } : {}) }
    : null;
}

function boundedQuotedPostPreview(value: string | undefined) {
  const normalized = String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
  const characters: string[] = [];
  let truncated = false;
  for (const character of normalized) {
    if (characters.length >= MAX_QUOTED_POST_PREVIEW_CHARACTERS) {
      truncated = true;
      break;
    }
    characters.push(character);
  }
  if (!truncated) return normalized;
  return `${characters
    .slice(0, MAX_QUOTED_POST_PREVIEW_CHARACTERS - 1)
    .join('')
    .trimEnd()}…`;
}

function discourseQuoteNodeAttribute(node: HTMLElement | null | undefined, name: string) {
  return String(node?.getAttribute(name) || '').trim();
}

function discourseQuoteNodeText(node: HTMLElement | null | undefined) {
  return textContentFromHtml(node?.toString() || '');
}

function quotedAuthorLabelFromTitle(title: HTMLElement | null, topicLink: HTMLElement | null | undefined) {
  if (!title) return '';
  const value = createForumTextIndex(title, topicLink ? new Set([topicLink]) : undefined)
    .range(title)
    .map(({ tape, start, end }) => tape.text.slice(start, end))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return (
    value.match(/^([^:：]{1,64})\s*[:：]/)?.[1]?.trim() ||
    value.match(/([^:：\s]{1,64})\s*[:：]\s*$/)?.[1]?.trim() ||
    ''
  );
}

function quotedAuthorLabelFromAvatarUrl(value: string) {
  const match =
    value.match(/(?:^|\/)user_avatar\/(?:[^/?#]+\/)?([^/?#]+)\/\d+(?:\/|$)/i) ||
    value.match(/(?:^|\/)letter_avatar\/([^/?#]+)\/\d+(?:\/|$)/i);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]).trim();
  } catch {
    return match[1].trim();
  }
}

export function discourseQuotedPostMetadataFromNode(
  node: HTMLElement,
  source: DiscourseSource,
  topicId?: string
): QuotedPostMetadata | null {
  if (!/\bquote\b/i.test(discourseQuoteNodeAttribute(node, 'class'))) return null;
  const reference = discourseQuotedPostReferenceFromAttributes(
    source,
    {
      'data-post': discourseQuoteNodeAttribute(node, 'data-post'),
      'data-topic': discourseQuoteNodeAttribute(node, 'data-topic')
    },
    topicId
  );
  if (!reference) return null;
  const title = node.querySelectorAll('.title').find((item) => item.closest('aside') === node) ?? null;
  const topicLink = [
    ...(title?.querySelectorAll('.quote-title__text-content a') || []),
    ...(title?.querySelectorAll('a') || [])
  ].find(
    (link) =>
      link.closest('aside') === node &&
      !parseForumUserLink(discourseQuoteNodeAttribute(link, 'href'), sourceCatalog[source].baseUrl)
  );
  const username = discourseQuoteNodeAttribute(node, 'data-username');
  const rawAvatar = discourseQuoteNodeAttribute(title?.querySelector('img'), 'src');
  const avatarUrl = absoluteUrl(rawAvatar, sourceCatalog[source].baseUrl);
  const avatar = avatarUrl && /^https?:\/\//i.test(avatarUrl) ? avatarUrl : undefined;
  const label =
    discourseQuoteNodeAttribute(node, 'data-display-name') ||
    quotedAuthorLabelFromTitle(title, topicLink) ||
    username ||
    quotedAuthorLabelFromAvatarUrl(rawAvatar);
  const preview = boundedQuotedPostPreview(
    discourseQuoteNodeText(node.querySelector('blockquote')).replace(/\[![^\]]+\][+-]?[ \t]*/gim, '')
  );
  const topicTitle = discourseQuoteNodeText(topicLink);
  const topicUrl = discourseQuoteNodeAttribute(topicLink, 'href');
  return {
    reference,
    ...(label ? { author: { label, ...(avatar ? { avatar } : {}), ...(username ? { username } : {}) } } : {}),
    ...(preview ? { preview } : {}),
    ...(topicTitle ? { topicTitle } : {}),
    ...(topicUrl ? { topicUrl } : {})
  };
}

function positivePostNumber(value: unknown) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

export function quotedPostReferenceFromReply(
  source: Source | undefined,
  topicId: string | undefined,
  postNumber: number | undefined
): QuotedPostReference | null {
  const normalizedTopicId = String(topicId || '').trim();
  const normalizedPostNumber = positivePostNumber(postNumber);
  return source && normalizedTopicId && normalizedPostNumber
    ? { source, topicId: normalizedTopicId, postNumber: normalizedPostNumber }
    : null;
}

export function discourseQuotedPostReferenceFromAttributes(
  source: DiscourseSource,
  attributes: Record<string, string | undefined>,
  fallbackTopicId?: string
): QuotedPostReference | null {
  return quotedPostReferenceFromReply(
    source,
    attributes['data-topic'] || fallbackTopicId,
    positivePostNumber(attributes['data-post']) || undefined
  );
}

export function quotedPostReferenceKey(reference: QuotedPostReference) {
  return `${reference.source}:${reference.topicId}:${reference.postNumber}`;
}

export function quotedPostsForSource(reply: Pick<Reply, 'quotedPosts'>, source: Source | undefined) {
  const quotes = reply.quotedPosts?.filter((quote) => quote.reference.source === source) ?? [];
  if (quotes.length < 2) return quotes;
  const counts = new Map<string, number>();
  return quotes.map((quote) => {
    const key = quotedPostReferenceKey(quote.reference);
    const occurrence = counts.get(key) ?? 0;
    counts.set(key, occurrence + 1);
    return occurrence ? { ...quote, occurrence } : quote;
  });
}

export function replyForQuotedPost(
  reference: QuotedPostReference,
  source: Source | undefined,
  topicId: string | undefined,
  repliesByFloor: Map<number, Reply>,
  loadedQuotedReplies: Record<string, Reply>
) {
  const loadedReply = loadedQuotedReplies[quotedPostReferenceKey(reference)];
  if (reference.source !== source || reference.topicId !== topicId) return loadedReply;
  const localReply = repliesByFloor.get(reference.postNumber);
  if (!localReply || (!localReply.preparedContent && loadedReply?.preparedContent)) return loadedReply;
  return localReply;
}

export function referencedPostAuthorName(post: Reply | undefined, label?: string) {
  return post?.author && post.author !== post.authorId ? post.author : label || post?.author || '';
}

export function replyTargetPost(
  floor: number | undefined,
  source: Source | undefined,
  topicId: string | undefined,
  repliesByFloor: Map<number, Reply>,
  loadedQuotedReplies: Record<string, Reply>
) {
  if (!floor) return undefined;
  return (
    repliesByFloor.get(floor) ??
    (source === 'linuxdo' && topicId
      ? loadedQuotedReplies[quotedPostReferenceKey({ source, topicId, postNumber: floor })]
      : undefined)
  );
}

export function replyQuotedPostInstanceKey(replyKey: string, reference: QuotedPostReference, occurrence = 0) {
  const key = `reply:${replyKey}:${quotedPostReferenceKey(reference)}`;
  return occurrence ? `${key}:occurrence-${occurrence}` : key;
}

export function topicQuotedPostInstanceKey(ownerTopicId: string, reference: QuotedPostReference, occurrence = 0) {
  const key = `topic:${ownerTopicId}:${quotedPostReferenceKey(reference)}`;
  return occurrence ? `${key}:occurrence-${occurrence}` : key;
}

export function topicOpeningPostAsReply(topic: TopicDetail): Reply {
  return {
    author: topic.author,
    authorId: topic.authorId,
    authorAvatar: topic.authorAvatar,
    authorLevelLabel: topic.authorLevelLabel,
    authorUrl: topic.authorUrl,
    contentHtml: topic.contentHtml,
    createdAt: topic.createdAt,
    floor: 1,
    commentId: topic.commentId,
    polls: topic.polls
  };
}
