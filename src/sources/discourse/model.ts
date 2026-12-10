import { normalizeTopicId, positiveInteger, positiveNumber } from '@/domain/forum/numericValues';
import {
  hasRenderableHtmlContent,
  isRecord,
  recordText,
  textContentFromHtml,
  textExcerptFromPlainText,
  toIsoString
} from '@/domain/forum/html';
import { stripDiscourseCalloutMarkersFromExcerpt } from './content';
import type {
  Category,
  DiscourseTagOption,
  DiscourseUserOption,
  ReactionSummary,
  Reply,
  RepliesResponse,
  ReplyOrder,
  ReplyWindowPosition,
  Source,
  TopicPoll,
  TopicPollOption
} from '@/domain/forum/models';

export function discourseTagOptions(value: unknown): DiscourseTagOption[] {
  const seen = new Set<string>();
  return (Array.isArray(value) ? value : []).filter(isRecord).flatMap((item) => {
    const name = String(item.name || item.id || '').trim();
    if (!name || seen.has(name)) return [];
    seen.add(name);
    const count = Number(item.count ?? item.topic_count);
    return [{ name, ...(Number.isInteger(count) && count >= 0 ? { topicCount: count } : {}) }];
  });
}

export function discourseUserOptions(
  value: unknown,
  avatarUrl: (template: unknown) => string | undefined
): DiscourseUserOption[] {
  return (Array.isArray(value) ? value : []).filter(isRecord).flatMap((user) => {
    const username = String(user.username || '').trim();
    if (!username) return [];
    const avatar = avatarUrl(user.avatar_template);
    const displayName = discourseDisplayName(user);
    return [
      {
        id: String(user.id || username),
        username,
        ...(displayName ? { displayName } : {}),
        ...(avatar ? { avatar } : {})
      }
    ];
  });
}

export function discourseStreamReplyWindow(
  stream: unknown[],
  {
    limit,
    order,
    position
  }: {
    limit: number;
    order: ReplyOrder;
    position: Exclude<ReplyWindowPosition, { kind: 'target' }>;
  }
): Omit<RepliesResponse, 'items'> & { postIds: unknown[] } {
  const pageSize = Math.max(1, Math.floor(limit));
  const totalCount = Math.max(0, stream.length - 1);
  if (totalCount === 0) {
    return {
      postIds: [],
      completeness: 'complete',
      currentPage: 1,
      currentOffset: 0,
      previousPage: null,
      previousOffset: null,
      hasMore: false,
      nextPage: null,
      nextOffset: null,
      totalCount
    };
  }
  const currentOffsetValue =
    position.kind === 'cursor'
      ? position.offset
      : order === 'newest'
        ? Math.floor((totalCount - 1) / pageSize) * pageSize
        : 0;
  if (
    typeof currentOffsetValue !== 'number' ||
    !Number.isSafeInteger(currentOffsetValue) ||
    currentOffsetValue < 0 ||
    currentOffsetValue >= totalCount
  ) {
    throw new Error('Discourse 回复游标已失效');
  }
  const currentOffset = currentOffsetValue;
  const resolvedPage = Math.floor(currentOffset / pageSize) + 1;
  if (position.kind === 'cursor' && position.page !== resolvedPage) {
    throw new Error('Discourse 回复游标与页码不一致');
  }
  const currentPage = resolvedPage;
  const endOffset = Math.min(totalCount, currentOffset + pageSize);
  const olderOffset = currentOffset > 0 ? Math.max(0, currentOffset - pageSize) : null;
  const newerOffset = endOffset < totalCount ? endOffset : null;
  const olderPage = olderOffset === null ? null : Math.max(1, currentPage - 1);
  const newerPage = newerOffset === null ? null : currentPage + 1;
  return {
    postIds: stream.slice(1 + currentOffset, 1 + endOffset),
    completeness: 'complete',
    currentPage,
    currentOffset,
    previousPage: order === 'oldest' ? olderPage : newerPage,
    previousOffset: order === 'oldest' ? olderOffset : newerOffset,
    hasMore: order === 'oldest' ? newerOffset !== null : olderOffset !== null,
    nextPage: order === 'oldest' ? newerPage : olderPage,
    nextOffset: order === 'oldest' ? newerOffset : olderOffset,
    totalCount
  };
}

function discourseWindowDisplaySubset<T>(items: T[], postIds: unknown[], idFor: (item: T) => unknown) {
  const ids = postIds.map(String);
  const requested = new Set(ids);
  const byId = new Map<string, T>();
  if (requested.size !== ids.length) throw new Error('Discourse 回复窗口不完整');
  for (const item of items) {
    const rawId = idFor(item);
    const id = rawId === undefined || rawId === null ? '' : String(rawId);
    if (!id) continue;
    if (!requested.has(id)) throw new Error('Discourse 回复窗口不完整');
    if (byId.has(id)) throw new Error('Discourse 回复窗口不完整');
    byId.set(id, item);
  }
  return ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
}

function validatedDiscourseFetchedWindow<T>(items: T[], postIds: unknown[], idFor: (item: T) => unknown) {
  const ordered = discourseWindowDisplaySubset(items, postIds, idFor);
  if (postIds.length > 0 && ordered.length === 0) throw new Error('Discourse 回复窗口不完整');
  return ordered;
}

export function discourseRepliesInStreamOrder(items: Reply[], postIds: unknown[], order: ReplyOrder) {
  const ordered = discourseWindowDisplaySubset(items, postIds, (item) => item.commentId);
  return order === 'newest' ? ordered.reverse() : ordered;
}

export function discourseVisiblePostIds(posts: unknown[], postIds: unknown[]) {
  return validatedDiscourseFetchedWindow(posts, postIds, (post) => (isRecord(post) ? post.id : null))
    .filter((post) => isRecord(post) && !post.deleted_at)
    .map((post) => String((post as Record<string, unknown>).id));
}

export function assertDiscourseTopicIdentity(data: unknown, id: string) {
  if (isRecord(data) && data.id !== undefined && data.id !== null && String(data.id) !== String(id)) {
    throw new Error('Discourse 主题身份不一致');
  }
}

export function discourseReplyWindow(data: unknown, limit: number) {
  const postStream = isRecord(data) && isRecord(data.post_stream) ? data.post_stream : {};
  const stream = Array.isArray(postStream.stream) ? postStream.stream : [];
  const posts = (Array.isArray(postStream.posts) ? postStream.posts : []).filter(
    (post): post is Record<string, unknown> => isRecord(post) && (positiveInteger(post.post_number) || 0) > 1
  );
  const remainingIds = new Set(posts.map((post) => String(post.id)));
  let firstIndex: number | undefined;
  let nextOffset = 0;
  for (let index = 1; index < stream.length && remainingIds.size > 0; index++) {
    if (index in stream && remainingIds.delete(String(stream[index]))) {
      firstIndex ??= index;
      nextOffset = index;
    }
  }
  if (remainingIds.size) throw new Error('Discourse 锚点回复流已变化');
  const pageSize = Math.max(1, limit);
  const currentOffset = (firstIndex ?? 1) - 1;
  const previousOffset = currentOffset > 0 ? Math.max(0, currentOffset - pageSize) : null;
  const hasMore = stream.length - 1 > nextOffset;
  return {
    posts,
    completeness: 'complete' as const,
    currentPage: Math.floor(currentOffset / pageSize) + 1,
    currentOffset,
    previousPage: previousOffset === null ? null : Math.floor(previousOffset / pageSize) + 1,
    previousOffset,
    hasMore,
    nextPage: hasMore ? Math.floor(nextOffset / pageSize) + 1 : null,
    nextOffset: hasMore ? nextOffset : null,
    totalCount: Math.max(0, stream.length - 1)
  };
}

export function discourseDisplayName(user?: Record<string, unknown>) {
  return user ? recordText(user, 'name', 'display_username') : '';
}

type DiscoursePostFields = Pick<Reply, 'author' | 'authorId' | 'createdAt' | 'commentId' | 'floor'> & {
  cookedHtml: string;
} & Partial<
    Pick<
      Reply,
      | 'likeCount'
      | 'liked'
      | 'canLike'
      | 'canEdit'
      | 'canDelete'
      | 'contentMarkdown'
      | 'bookmarkId'
      | 'bookmarked'
      | 'replyTarget'
      | 'acceptedAnswer'
      | 'wiki'
      | 'hidden'
      | 'folded'
      | 'systemAction'
      | 'postType'
      | 'actionCode'
      | 'reactionSummary'
      | 'currentUserReaction'
    >
  >;

function nonNegativeNumber(value: unknown) {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}

function tagNames(value: unknown) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((tag) => {
      if (typeof tag === 'string') {
        return tag.trim();
      }
      return isRecord(tag) ? String(tag.name || tag.slug || '').trim() : '';
    })
    .filter(Boolean);
}

function acceptedAnswerFloor(value: unknown) {
  if (!isRecord(value) || !Array.isArray(value.accepted_answers)) {
    return undefined;
  }
  return positiveNumber(value.accepted_answers.find(isRecord)?.post_number);
}

function stringArray(value: unknown) {
  return Array.isArray(value) ? value.map((item) => String(item || '').trim()).filter(Boolean) : [];
}

function likeAction(value: unknown) {
  return Array.isArray(value) ? value.find((item) => isRecord(item) && Number(item.id) === 2) : undefined;
}

function reactionSummary(value: unknown): ReactionSummary[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const reactions = value.filter(isRecord).flatMap((item): ReactionSummary[] => {
    const id = String(item.id || '').trim();
    const count = positiveNumber(item.count);
    return id && count ? [{ id, count }] : [];
  });
  return reactions.length ? reactions : undefined;
}

export function discourseUsersById(value: unknown) {
  const users = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(value)) {
    return users;
  }
  value.filter(isRecord).forEach((user) => {
    if (user.id !== undefined && user.id !== null) {
      users.set(String(user.id), user);
    }
  });
  return users;
}

export function discourseOriginalPoster(topic: Record<string, unknown>, users: Map<string, Record<string, unknown>>) {
  const posters = Array.isArray(topic.posters) ? topic.posters : [];
  const poster =
    posters.find((item) => isRecord(item) && /original poster/i.test(String(item.description || ''))) ||
    posters.find(isRecord);
  return isRecord(poster) ? users.get(String(poster.user_id)) : undefined;
}

export function discourseCategories(
  data: unknown,
  source: Source,
  options: { includeParentSlug?: boolean } = {}
): Category[] {
  if (!isRecord(data)) {
    return [];
  }
  const categories = Array.isArray(data.categories)
    ? data.categories
    : isRecord(data.category_list) && Array.isArray(data.category_list.categories)
      ? data.category_list.categories
      : [];
  const records = categories.filter(isRecord);
  const slugs = new Map(records.map((category) => [String(category.id), String(category.slug || '')]));
  return records.flatMap((category): Category[] => {
    const id = String(category.id ?? '').trim();
    const name = String(category.name || '').trim();
    const slug = String(category.slug || '').trim();
    if (!id || !name || id === '1' || slug.toLowerCase() === 'uncategorized' || name === '未分类') {
      return [];
    }
    const parentId = category.parent_category_id ? String(category.parent_category_id) : undefined;
    const topicCount = nonNegativeNumber(category.topic_count);
    return [
      {
        source,
        id,
        name,
        ...(slug ? { slug } : {}),
        ...(parentId
          ? {
              parentId,
              ...(options.includeParentSlug && slugs.get(parentId) ? { parentSlug: slugs.get(parentId) } : {})
            }
          : {}),
        ...(topicCount === undefined ? {} : { topicCount }),
        ...(category.read_restricted === true ? { readRestricted: true } : {})
      }
    ];
  });
}

function discoursePoll(
  poll: Record<string, unknown>,
  {
    postId,
    selectedIds,
    includeType = false
  }: { postId?: string; selectedIds: ReadonlySet<string>; includeType?: boolean }
): TopicPoll | undefined {
  const name = String(poll.name || '').trim();
  const options = (Array.isArray(poll.options) ? poll.options : [])
    .filter(isRecord)
    .flatMap((option): TopicPollOption[] => {
      const id = String(option.id || '').trim();
      const label =
        (typeof option.html === 'string' && textContentFromHtml(option.html, { includeImageAlt: true }).trim()) ||
        String(option.label || '')
          .replace(/\s+/g, ' ')
          .trim();
      if (!id || !label) return [];
      const count = nonNegativeNumber(option.votes);
      return [{ id, label, ...(count !== undefined ? { count } : {}), selected: selectedIds.has(id) }];
    });
  if (!options.length) return undefined;
  const type = String(poll.type || '').trim();
  const readonly = type === 'ranked_choice' || type === 'number';
  const participantCount = nonNegativeNumber(poll.voters);
  const min = positiveNumber(poll.min);
  const max = positiveNumber(poll.max);
  const restrictedGroups =
    typeof poll.groups === 'string'
      ? poll.groups
          .split(',')
          .map((group) => group.trim().toLowerCase())
          .filter(Boolean)
      : [];
  return {
    id: String(poll.id || name || '').trim() || undefined,
    name: name || undefined,
    postId,
    ...(restrictedGroups.length ? { restrictedGroups } : {}),
    ...((includeType && type) || readonly ? { type } : {}),
    title: textContentFromHtml(String(poll.title || '')).trim() || undefined,
    multiple: type === 'multiple',
    voted: selectedIds.size > 0,
    closed:
      String(poll.status || '')
        .trim()
        .toLowerCase() === 'closed' || Boolean(poll.close && Date.parse(String(poll.close)) <= Date.now()),
    public: typeof poll.public === 'boolean' ? poll.public : undefined,
    ...(readonly ? { readonly: true } : {}),
    ...(participantCount !== undefined ? { participantCount } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    options
  };
}

export function discourseVoteReceipt(
  payload: unknown,
  target: { postId: string; pollName: string; pollId?: string; optionIds?: string[] }
) {
  if (!isRecord(payload) || !isRecord(payload.poll) || payload.poll.name !== target.pollName) {
    return undefined;
  }
  if (
    (target.pollId && target.pollId !== target.pollName && String(payload.poll.id) !== target.pollId) ||
    (payload.poll.post_id !== undefined && String(payload.poll.post_id) !== target.postId)
  )
    return undefined;
  const selectedIds = new Set(stringArray(payload.vote));
  if (
    !selectedIds.size ||
    (target.optionIds &&
      (selectedIds.size !== target.optionIds.length || !target.optionIds.every((id) => selectedIds.has(id))))
  )
    return undefined;
  const poll = discoursePoll(payload.poll, { postId: target.postId, selectedIds });
  return poll?.options.filter((option) => option.selected).length === selectedIds.size ? poll : undefined;
}

export function discourseLikeReceipt(body: unknown, postId: number, active: boolean, status?: number) {
  if (!active && status === 204) return { liked: false, currentUserReaction: null };
  const post = discoursePostFields(body);
  if (!post || post.commentId !== postId || post.liked !== active) return;
  return {
    liked: post.liked,
    ...(post.likeCount === undefined ? {} : { likeCount: post.likeCount }),
    ...(post.canLike === undefined ? {} : { canLike: post.canLike }),
    ...('currentUserReaction' in post ? { currentUserReaction: post.currentUserReaction } : {}),
    ...(post.reactionSummary ? { reactionSummary: post.reactionSummary } : {})
  };
}

export function discoursePolls(
  post: unknown,
  { includeType }: { includeType?: boolean } = {}
): TopicPoll[] | undefined {
  if (!isRecord(post) || !Array.isArray(post.polls)) return undefined;
  const votesByPoll = isRecord(post.polls_votes) ? post.polls_votes : {};
  const postId = positiveNumber(post.id);
  const polls = post.polls.filter(isRecord).flatMap((poll) => {
    const name = String(poll.name || '').trim();
    const parsed = discoursePoll(poll, {
      postId: postId ? String(postId) : undefined,
      selectedIds: new Set(stringArray(name ? votesByPoll[name] : undefined)),
      includeType
    });
    return parsed ? [parsed] : [];
  });
  return polls.length ? polls : undefined;
}

export function discoursePostFields(
  raw: unknown,
  options: { allowUserDeletedPlaceholder?: boolean } = {}
): DiscoursePostFields | null {
  if (!isRecord(raw)) {
    return null;
  }
  const cookedHtml = typeof raw.cooked === 'string' ? raw.cooked : '';
  const userDeletedPlaceholder =
    raw.user_deleted === true && options.allowUserDeletedPlaceholder === true && !raw.deleted_at;
  if (raw.deleted_at || (raw.user_deleted === true && !userDeletedPlaceholder)) {
    return null;
  }
  const action = likeAction(raw.actions_summary);
  const liked = isRecord(action) ? Boolean(action.acted) : undefined;
  const canLike =
    raw.yours === true
      ? false
      : isRecord(action)
        ? action.acted === true
          ? action.can_undo === true
          : typeof action.can_act === 'boolean'
            ? action.can_act
            : undefined
        : undefined;
  const commentId = positiveInteger(raw.id);
  const floor = positiveInteger(raw.post_number);
  const username = String(raw.username || '').trim();
  const createdAt = toIsoString(raw.created_at);
  const actionCode = String(raw.action_code || '').trim();
  if (
    !commentId &&
    !floor &&
    !username &&
    !actionCode &&
    !userDeletedPlaceholder &&
    !hasRenderableHtmlContent(cookedHtml)
  ) {
    return null;
  }
  const likeCount = nonNegativeNumber(raw.like_count);
  const contentMarkdown = typeof raw.raw === 'string' ? raw.raw : '';
  const bookmarkId = positiveNumber(raw.bookmark_id);
  const replyToUser = isRecord(raw.reply_to_user) ? raw.reply_to_user : undefined;
  const replyTargetUsername = String(replyToUser?.username || '').trim();
  const replyTargetAuthor = discourseDisplayName(replyToUser) || replyTargetUsername;
  const replyTargetFloor = positiveInteger(raw.reply_to_post_number);
  const replyTarget =
    replyTargetFloor || replyTargetAuthor
      ? {
          ...(replyTargetFloor ? { floor: replyTargetFloor } : {}),
          ...(replyTargetAuthor
            ? {
                author: {
                  name: replyTargetAuthor,
                  ...(replyTargetUsername ? { username: replyTargetUsername } : {})
                }
              }
            : {})
        }
      : undefined;
  const postType = Number(raw.post_type);
  const isSystemAction = postType === 2 || postType === 3;
  const reactions = reactionSummary(raw.reactions);
  const currentUserReaction =
    isRecord(raw.current_user_reaction) && typeof raw.current_user_reaction.id === 'string'
      ? { id: raw.current_user_reaction.id, canUndo: raw.current_user_reaction.can_undo === true }
      : null;
  return {
    author: discourseDisplayName(raw) || username,
    authorId: username || undefined,
    cookedHtml,
    createdAt,
    commentId,
    floor,
    ...(likeCount === undefined ? {} : { likeCount }),
    ...(liked === undefined ? {} : { liked }),
    ...(canLike === undefined ? {} : { canLike }),
    ...(raw.can_edit === true ? { canEdit: true } : {}),
    ...(typeof raw.can_delete === 'boolean' ? { canDelete: raw.can_delete } : {}),
    ...(contentMarkdown ? { contentMarkdown } : {}),
    ...(bookmarkId
      ? { bookmarkId, bookmarked: true }
      : typeof raw.bookmarked === 'boolean'
        ? { bookmarked: raw.bookmarked }
        : {}),
    ...(replyTarget ? { replyTarget } : {}),
    ...(raw.accepted_answer === true ? { acceptedAnswer: true } : {}),
    ...(raw.wiki === true ? { wiki: true } : {}),
    ...(raw.hidden === true ? { hidden: true } : {}),
    ...(raw.post_folding_status ? { folded: true } : {}),
    ...(isSystemAction ? { systemAction: true } : {}),
    ...(postType === 1 || postType === 2 || postType === 3 || postType === 4 ? { postType } : {}),
    ...(actionCode ? { actionCode } : {}),
    ...(reactions ? { reactionSummary: reactions } : {}),
    ...('current_user_reaction' in raw ? { currentUserReaction } : {})
  };
}

export function discourseTopicFields(raw: unknown) {
  if (!isRecord(raw)) {
    return null;
  }
  const id = normalizeTopicId(raw.id);
  const plainTitle = recordText(raw, 'unicode_title', 'title');
  const title = plainTitle || textContentFromHtml(recordText(raw, 'fancy_title'), { includeImageAlt: true });
  const createdAt = toIsoString(raw.created_at);
  const postCount = positiveInteger(raw.posts_count);
  if (!id || !title || !createdAt || !postCount) {
    return null;
  }
  const lastReplyAt = toIsoString(raw.bumped_at || raw.last_posted_at) || createdAt;
  const viewCount = nonNegativeNumber(raw.views);
  const categoryId = raw.category_id === undefined || raw.category_id === null ? undefined : String(raw.category_id);
  const tags = tagNames(raw.tags);
  const acceptedAnswerPostNumber = acceptedAnswerFloor(raw);
  const slowModeSeconds = positiveNumber(raw.slow_mode_seconds);
  return {
    id,
    title,
    categoryId,
    createdAt,
    lastReplyAt,
    replyCount: postCount - 1,
    ...(viewCount === undefined ? {} : { viewCount }),
    excerpt: textExcerptFromPlainText(stripDiscourseCalloutMarkersFromExcerpt(textContentFromHtml(raw.excerpt || ''))),
    ...(tags.length ? { tags } : {}),
    ...(raw.closed === true ? { closed: true } : {}),
    ...(raw.archived === true ? { archived: true } : {}),
    ...(raw.pinned === true || raw.pinned_globally === true ? { pinned: true } : {}),
    ...(raw.has_accepted_answer === true || acceptedAnswerPostNumber ? { solved: true } : {}),
    ...(acceptedAnswerPostNumber ? { acceptedAnswerFloor: acceptedAnswerPostNumber } : {}),
    ...(slowModeSeconds ? { slowModeSeconds } : {})
  };
}
