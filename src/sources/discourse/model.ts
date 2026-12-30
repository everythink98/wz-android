import { normalizeTopicId, positiveInteger, positiveNumber, strictPositiveInteger } from '@/domain/forum/numericValues';
import {
  hasRenderableHtmlContent,
  textContentFromHtml,
  textExcerptFromPlainText,
  toIsoString
} from '@/domain/forum/html';
import { isRecord, recordText } from '@/domain/shared/record';
import { stripDiscourseCalloutMarkersFromExcerpt } from '@/domain/forum/callouts';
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
  Topic,
  TopicPoll,
  TopicPollOption
} from '@/domain/forum/models';

function parseRecords<T>(value: unknown, parse: (item: Record<string, unknown>) => T | undefined): T[] {
  const parsed: T[] = [];
  if (!Array.isArray(value)) return parsed;
  for (const raw of value) {
    if (!isRecord(raw)) continue;
    const item = parse(raw);
    if (item !== undefined) parsed.push(item);
  }
  return parsed;
}

export function discourseTagOptions(value: unknown): DiscourseTagOption[] {
  const seen = new Set<string>();
  return parseRecords(value, (item) => {
    const name = String(item.name || item.id || '').trim();
    if (!name || seen.has(name)) return;
    seen.add(name);
    const count = Number(item.count ?? item.topic_count);
    return { name, ...(Number.isInteger(count) && count >= 0 ? { topicCount: count } : {}) };
  });
}

export function discourseUserOptions(
  value: unknown,
  avatarUrl: (template: unknown) => string | undefined
): DiscourseUserOption[] {
  return parseRecords(value, (user) => {
    const username = String(user.username || '').trim();
    if (!username) return;
    const avatar = avatarUrl(user.avatar_template);
    const displayName = discourseDisplayName(user);
    return {
      id: String(user.id || username),
      username,
      ...(displayName ? { displayName } : {}),
      ...(avatar ? { avatar } : {})
    };
  });
}

// Anchors and indexed pages use the same chronological interval [start, end).
// The display order changes which boundary leads to the next page.
function replyWindowBounds(totalCount: number, pageSize: number, start: number, end: number, order: ReplyOrder) {
  const older = start > 0 ? Math.max(0, start - pageSize) : null;
  const newer = end < totalCount ? end : null;
  const previousOffset = order === 'oldest' ? older : newer;
  const nextOffset = order === 'oldest' ? newer : older;
  const pageAt = (offset: number) => Math.floor(offset / pageSize) + 1;
  return {
    totalCount,
    currentOffset: start,
    currentPage: pageAt(start),
    previousOffset,
    previousPage: previousOffset === null ? null : pageAt(previousOffset),
    nextOffset,
    nextPage: nextOffset === null ? null : pageAt(nextOffset),
    hasMore: nextOffset !== null
  };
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
  if (!totalCount) return { postIds: [], completeness: 'complete', ...replyWindowBounds(0, pageSize, 0, 0, order) };
  const lastPage = Math.floor((totalCount - 1) / pageSize) * pageSize;
  const start = position.kind === 'cursor' ? position.offset : order === 'newest' ? lastPage : 0;
  if (
    start === null ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    start > totalCount ||
    (start === totalCount && !(position.kind === 'cursor' && position.afterDeletion))
  ) {
    throw new Error('Discourse 回复游标已失效');
  }
  if (position.kind === 'cursor' && position.page !== Math.floor(start / pageSize) + 1) {
    throw new Error('Discourse 回复游标与页码不一致');
  }
  // Removing the only row of the last interval makes its former start invalid.
  const currentOffset = start === totalCount ? lastPage : start;
  const boundary = position.kind === 'cursor' ? position.endOffset : undefined;
  if (boundary !== undefined && (!Number.isSafeInteger(boundary) || boundary <= currentOffset))
    throw new Error('Discourse 回复游标已失效');
  const endOffset = Math.min(totalCount, currentOffset + pageSize, boundary ?? totalCount);
  return {
    postIds: stream.slice(1 + currentOffset, 1 + endOffset),
    completeness: 'complete',
    streamEndOffset: endOffset,
    ...replyWindowBounds(totalCount, pageSize, currentOffset, endOffset, order)
  };
}

function discourseWindowDisplaySubset<T>(items: T[], postIds: unknown[], idFor: (item: T) => unknown) {
  // Map preserves the stream order. A null slot is requested but not yet filled.
  const slots = new Map<string, T | null>();
  for (const id of postIds.map(String)) slots.set(id, null);
  if (slots.size !== postIds.length) throw new Error('Discourse 回复窗口不完整');
  for (const item of items) {
    const id = String(idFor(item) ?? '');
    if (!id) continue;
    if (slots.get(id) !== null) throw new Error('Discourse 回复窗口不完整');
    slots.set(id, item);
  }
  const ordered: T[] = [];
  for (const item of slots.values()) if (item !== null) ordered.push(item);
  return ordered;
}

export function discourseRepliesInStreamOrder(items: Reply[], postIds: unknown[], order: ReplyOrder) {
  const ordered = discourseWindowDisplaySubset(items, postIds, (item) => item.commentId);
  return order === 'newest' ? ordered.reverse() : ordered;
}

export function discourseReplyCoverage(posts: unknown[], postIds: unknown[]) {
  const ordered = discourseWindowDisplaySubset(posts, postIds, (post) => (isRecord(post) ? post.id : null));
  if (postIds.length && !ordered.length) throw new Error('Discourse 回复窗口不完整');
  const visiblePostIds: string[] = [];
  for (const post of ordered) if (isRecord(post) && !post.deleted_at) visiblePostIds.push(String(post.id));
  return { visiblePostIds, covered: ordered.length };
}

export function assertDiscourseTopicIdentity(data: unknown, id: string) {
  if (isRecord(data) && data.id !== undefined && data.id !== null && String(data.id) !== String(id)) {
    throw new Error('Discourse 主题身份不一致');
  }
}

export function belongsToDiscourseTopic(post: Record<string, unknown>, topicId?: string) {
  return topicId === undefined || post.topic_id === undefined || String(post.topic_id) === topicId;
}

export function discoursePostStream(data: unknown): { stream: unknown[]; embeddedPosts: unknown[] } {
  const postStream = isRecord(data) && isRecord(data.post_stream) ? data.post_stream : {};
  const stream = Array.isArray(postStream.stream) ? postStream.stream : [];
  const embeddedPosts = Array.isArray(postStream.posts) ? postStream.posts : [];
  return { stream, embeddedPosts };
}

export const discoursePostId = strictPositiveInteger;

export function isEditableDiscourseReply(post: Record<string, unknown>, floor?: number) {
  const number = post.post_number;
  return (
    typeof number === 'number' &&
    Number.isSafeInteger(number) &&
    number > 1 &&
    (floor === undefined || number === floor) &&
    post.can_edit === true
  );
}

export function discourseCreatedOpeningPost(data: Record<string, unknown>) {
  const post = data.post ?? data;
  if (!isRecord(post) || post.post_number !== 1 || !discoursePostId(post.id)) return;
  const topicId = discoursePostId(post.topic_id);
  if (topicId) return { post, topicId };
}

// posts_count covers the whole topic. Only a complete, ordered set of
// embedded identities can substitute for a missing pagination index.
function completeEmbeddedStream(data: unknown, posts: unknown[]) {
  if (!isRecord(data) || discoursePostId(data.posts_count) !== posts.length) return;
  const ids = new Set<number>();
  let lastFloor = 0;
  for (const post of posts) {
    if (!isRecord(post) || post.deleted_at) return;
    const id = discoursePostId(post.id);
    const floor = discoursePostId(post.post_number);
    if (!id || ids.has(id) || !floor || floor <= lastFloor || (!lastFloor && floor !== 1)) return;
    if (post.topic_id !== undefined && String(post.topic_id) !== String(data.id)) return;
    ids.add(id);
    lastFloor = floor;
  }
  return [...ids];
}

// A filtered stream can contain fewer posts than posts_count. Membership
// protects the displayed subset; only a contiguous interval advances a cursor.
function indexEmbeddedReplies(stream: unknown[], embeddedPosts: unknown[], topicId?: string) {
  const opening = discoursePostId(stream[0]);
  if (!opening) return;
  const ids = new Set<number>();
  const candidates: { id?: number; post?: Record<string, unknown> }[] = [];
  let complete = true;
  let lastFloor = 1;
  for (const post of embeddedPosts) {
    if (!isRecord(post)) {
      complete = false;
      continue;
    }
    const id = discoursePostId(post.id);
    // A mismatched body cannot satisfy a slot. Its stream ID can still locate
    // the gap for a read scoped to the requested topic.
    if (!belongsToDiscourseTopic(post, topicId)) {
      complete = false;
      if (id && id !== opening && !ids.has(id)) {
        ids.add(id);
        candidates.push({ id });
      }
      continue;
    }
    if (post.deleted_at && (!id || id === opening)) continue;
    const floor = discoursePostId(post.post_number);
    if (floor === 1) {
      if (id !== undefined && id !== opening) return;
      continue;
    }
    if (!floor && id === opening) {
      complete = false;
      continue;
    }
    if (!id) {
      complete = false;
      candidates.push({ post });
      continue;
    }
    if (ids.has(id)) {
      complete = false;
      continue;
    }
    ids.add(id);
    if (!post.deleted_at) {
      if (!floor || floor <= lastFloor) complete = false;
      if (floor) lastFloor = floor;
    }
    // A missing floor prevents consuming the slot, not displaying its text.
    candidates.push({ id, post });
  }
  const found = new Map<number, number>();
  let firstIndex = 1;
  for (let index = 1; index < stream.length && found.size < ids.size; index++) {
    const id = discoursePostId(stream[index]);
    if (id === undefined || !ids.has(id)) continue;
    if (found.has(id)) return;
    if (!found.size) firstIndex = index;
    found.set(id, index);
  }
  // A deleted post covers a slot only if its ID is still in the stream.
  // Filtered streams can omit it entirely without invalidating visible neighbours.
  const slots: (Record<string, unknown> | undefined)[] = [];
  let consumed = 0;
  for (const { id, post } of candidates) {
    if ((!post || post.deleted_at) && (!id || !found.has(id))) continue;
    if (id && !found.has(id)) return;
    if (
      slots.length === consumed &&
      post &&
      id &&
      found.get(id) === firstIndex + consumed &&
      (post.deleted_at || discoursePostId(post.post_number))
    )
      consumed++;
    slots.push(post);
  }
  return { slots, positions: found, firstIndex, consumed, complete: complete && consumed === slots.length };
}

export function discourseReplyStream(data: unknown, topicId?: string, deleted?: number[]) {
  let { stream, embeddedPosts } = discoursePostStream(data);
  if (!stream.length) stream = completeEmbeddedStream(data, embeddedPosts) ?? [];
  const pending: number[] = [];
  if (deleted?.length) {
    // An index may lag behind several confirmed deletes. Filter before deriving any bounds.
    const omitted = new Set(deleted);
    stream = stream.filter((id) => {
      const number = discoursePostId(id);
      if (!number || !omitted.has(number)) return true;
      pending.push(number);
      return false;
    });
    embeddedPosts = embeddedPosts.filter((post) => !isRecord(post) || !omitted.has(discoursePostId(post.id) ?? 0));
  }
  return { stream, embeddedPosts, pending, index: indexEmbeddedReplies(stream, embeddedPosts, topicId) };
}

export function discourseReplyWindow(data: unknown, limit: number, topicId?: string, deleted?: number[]) {
  const { stream, index } = discourseReplyStream(data, topicId, deleted);
  if (!index) throw new Error('Discourse 锚点回复流已变化，回复列表不完整，请刷新后重试');
  const { slots, firstIndex, consumed, complete } = index;
  const currentOffset = firstIndex - 1;
  const streamEndOffset = currentOffset + consumed;
  return {
    posts: slots.filter((post): post is Record<string, unknown> => Boolean(post && !post.deleted_at)),
    positions: index.positions,
    completeness: complete ? ('complete' as const) : ('partial' as const),
    streamEndOffset,
    ...replyWindowBounds(stream.length - 1, Math.max(1, limit), currentOffset, streamEndOffset, 'oldest')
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
  if (!Array.isArray(value)) return;
  const names: string[] = [];
  for (const tag of value) {
    const name = typeof tag === 'string' ? tag.trim() : isRecord(tag) ? String(tag.name || tag.slug || '').trim() : '';
    if (name) names.push(name);
  }
  return names;
}

function stringArray(value: unknown) {
  return Array.isArray(value) ? value.map((item) => String(item || '').trim()).filter(Boolean) : [];
}

function likeAction(value: unknown) {
  return Array.isArray(value) ? value.find((item) => isRecord(item) && Number(item.id) === 2) : undefined;
}

function reactionSummary(value: unknown): ReactionSummary[] | undefined {
  const reactions = parseRecords(value, (item) => {
    const id = String(item.id || '').trim();
    const count = positiveNumber(item.count);
    return id && count ? { id, count } : undefined;
  });
  return reactions.length ? reactions : undefined;
}

export function discourseUsersById(value: unknown) {
  const users = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(value)) {
    return users;
  }
  for (const user of value) {
    if (isRecord(user) && user.id !== undefined && user.id !== null) users.set(String(user.id), user);
  }
  return users;
}

export function discourseOriginalPoster(topic: Record<string, unknown>, users: Map<string, Record<string, unknown>>) {
  const posters = Array.isArray(topic.posters) ? topic.posters : [];
  const poster =
    posters.find((item) => isRecord(item) && /original poster/i.test(String(item.description || ''))) ||
    posters.find(isRecord);
  return isRecord(poster) ? users.get(String(poster.user_id)) : undefined;
}

export function discourseCategoryRows(data: unknown): unknown[] | undefined {
  if (!isRecord(data)) return;
  if (Array.isArray(data.categories)) return data.categories;
  if (isRecord(data.category_list) && Array.isArray(data.category_list.categories)) {
    return data.category_list.categories;
  }
}

export function discourseCategoryIdentity(category: Record<string, unknown>) {
  const id = recordText(category, 'id');
  const name = typeof category.name === 'string' ? category.name.trim() : '';
  return id && name ? { id, name } : undefined;
}

export function discourseCategories(data: unknown, source: Source): Category[] {
  const categories = discourseCategoryRows(data) ?? [];
  const slugs = new Map<string, string>();
  for (const category of categories) {
    if (isRecord(category)) slugs.set(String(category.id), String(category.slug || ''));
  }
  return parseRecords<Category>(categories, (category) => {
    const identity = discourseCategoryIdentity(category);
    if (!identity) return;
    const { id, name } = identity;
    const slug = String(category.slug || '').trim();
    if (id === '1' || slug.toLowerCase() === 'uncategorized' || name === '未分类') return;
    const parentId = category.parent_category_id ? String(category.parent_category_id) : undefined;
    const parentSlug = parentId && slugs.get(parentId);
    const topicCount = nonNegativeNumber(category.topic_count);
    return {
      source,
      id,
      name,
      ...(slug ? { slug } : {}),
      ...(parentId ? { parentId } : {}),
      ...(parentSlug ? { parentSlug } : {}),
      ...(topicCount === undefined ? {} : { topicCount }),
      ...(category.read_restricted === true ? { readRestricted: true } : {})
    };
  });
}

function discoursePoll(
  poll: Record<string, unknown>,
  { postId, selectedIds }: { postId?: string; selectedIds: ReadonlySet<string> }
): TopicPoll | undefined {
  const name = String(poll.name || '').trim();
  const options = parseRecords<TopicPollOption>(poll.options, (option) => {
    const id = String(option.id || '').trim();
    const label =
      (typeof option.html === 'string' && textContentFromHtml(option.html, { includeImageAlt: true }).trim()) ||
      String(option.label || '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!id || !label) return;
    const count = nonNegativeNumber(option.votes);
    return { id, label, ...(count !== undefined ? { count } : {}), selected: selectedIds.has(id) };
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
    title: textContentFromHtml(String(poll.title || '')).trim() || undefined,
    multiple: type === 'multiple',
    voted: selectedIds.size > 0,
    closed:
      String(poll.status || '')
        .trim()
        .toLowerCase() === 'closed' || Boolean(poll.close && Date.parse(String(poll.close)) <= Date.now()),
    public: typeof poll.public === 'boolean' ? poll.public : undefined,
    ...(readonly ? { type, readonly: true } : {}),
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

export function discoursePolls(post: unknown): TopicPoll[] | undefined {
  if (!isRecord(post) || !Array.isArray(post.polls)) return undefined;
  const votesByPoll = isRecord(post.polls_votes) ? post.polls_votes : {};
  const postId = positiveNumber(post.id);
  const polls = parseRecords(post.polls, (poll) => {
    const name = String(poll.name || '').trim();
    return discoursePoll(poll, {
      postId: postId ? String(postId) : undefined,
      selectedIds: new Set(stringArray(name ? votesByPoll[name] : undefined))
    });
  });
  return polls.length ? polls : undefined;
}

// Discourse omits polls_votes when the viewer cast no votes on this post. An unreadable
// entry, unlike an omitted one, cannot establish that the viewer may vote again.
export function discourseVoteReadback(
  post: unknown,
  { topicId, postId, pollName }: { topicId: string; postId: string; pollName: string }
) {
  if (!isRecord(post) || String(post.id) !== postId || String(post.topic_id) !== topicId) return;
  const votes = post.polls_votes;
  if (votes !== undefined && !isRecord(votes)) return;
  const selected = votes?.[pollName];
  const matches = discoursePolls(post)?.filter((poll) => poll.postId === postId && poll.name === pollName);
  if (matches?.length !== 1) return;
  const [poll] = matches;
  if (
    selected !== undefined &&
    (!Array.isArray(selected) ||
      !selected.length ||
      selected.length !== poll.options.filter((option) => option.selected).length)
  )
    return;
  return poll;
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
  const floor = discoursePostId(raw.post_number);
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
  const reaction = raw.current_user_reaction;
  const currentUserReaction =
    reaction === null
      ? null
      : isRecord(reaction) && typeof reaction.id === 'string' && reaction.id.trim()
        ? { id: reaction.id, canUndo: reaction.can_undo === true }
        : undefined;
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
    ...(currentUserReaction !== undefined ? { currentUserReaction } : {})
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
  const acceptedAnswerPostNumber = Array.isArray(raw.accepted_answers)
    ? positiveNumber(raw.accepted_answers.find(isRecord)?.post_number)
    : undefined;
  const slowModeSeconds = positiveNumber(raw.slow_mode_seconds);
  const topic: Omit<Topic, 'source' | 'url' | 'author'> = {
    id,
    title,
    categoryId,
    createdAt,
    lastReplyAt,
    replyCount: postCount - 1
  };
  if (viewCount !== undefined) topic.viewCount = viewCount;
  topic.excerpt = textExcerptFromPlainText(
    stripDiscourseCalloutMarkersFromExcerpt(textContentFromHtml(raw.excerpt || ''))
  );
  if (tags?.length) topic.tags = tags;
  if (raw.closed === true) topic.closed = true;
  if (raw.archived === true) topic.archived = true;
  if (raw.pinned === true || raw.pinned_globally === true) topic.pinned = true;
  if (raw.has_accepted_answer === true || acceptedAnswerPostNumber) topic.solved = true;
  if (acceptedAnswerPostNumber) topic.acceptedAnswerFloor = acceptedAnswerPostNumber;
  if (slowModeSeconds) topic.slowModeSeconds = slowModeSeconds;
  return topic;
}
