import { withDefaultBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { RequestCanceledError } from '@/platform/network/request';
import type {
  Reply,
  RepliesResponse,
  ReplyOrder,
  ReplyWindowPosition,
  Topic,
  TopicDetail
} from '@/domain/forum/models';
import { hasRenderableHtmlContent } from '@/domain/forum/html';
import { isRecord } from '@/domain/shared/record';
import { discoursePostPolicy } from '@/sources/discourse/policy';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { LINUXDO_BASE_URL as BASE_URL, linuxDoAvatarUrl as avatarUrl, linuxDoUserUrl as userUrl } from './protocol';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  assertDiscourseTopicIdentity,
  belongsToDiscourseTopic,
  discoursePolls,
  discoursePostFields,
  discoursePostId,
  discoursePostStream,
  discourseRepliesInStreamOrder,
  discourseReplyStream,
  discourseReplyWindow,
  discourseStreamReplyWindow,
  discourseReplyCoverage,
  isEditableDiscourseReply
} from '@/sources/discourse/model';
import { prepareLinuxDoContent } from './parser';
import { linuxDoBoostFields } from './boosts';
import { orientReplyWindow } from '@/sources/replyWindows';
import { discourseReadingFromJson } from '@/domain/forum/discourseReading';
import {
  applyReplyDeletions,
  replyDeletionsFromError,
  RestrictedTopicError,
  withReplyDeletions
} from '@/sources/sourceErrors';
import {
  categoryMapForTopics,
  categoryMapFromData,
  fetchLinuxDoJson,
  linuxDoLevelLabel,
  normalizeTopic,
  type LinuxDoOptions
} from './reader';

function assertPrivateTopic(data: Record<string, unknown>, id: string, options: LinuxDoOptions) {
  if (options.linuxDoAccess?.authenticated !== true || String(data.id) !== id)
    throw new Error('无法确认私信会话身份，请刷新后重试');
  if (data.archetype === 'regular')
    throw Object.assign(new Error('该私信已转为公开主题，草稿会保留。'), {
      reason: 'private-topic-now-public',
      topicId: id
    });
  if (data.archetype !== 'private_message') throw new Error('原站未确认此主题仍为私信，请刷新后重试');
}

function linuxDoReplyPermission(data: Record<string, unknown>, options: LinuxDoOptions) {
  if (options.linuxDoAccess?.authenticated !== true || !isRecord(data.details)) return undefined;
  return data.details.can_create_post === true;
}

async function readLinuxDoActionTopic(id: string, options: LinuxDoOptions, floor?: number) {
  if (!/^[1-9]\d*$/.test(id) || options.linuxDoAccess?.authenticated !== true)
    throw new Error('无法确认 linux.do 主题目标');
  const data = await fetchLinuxDoJson<Record<string, unknown>>(
    `/t/${id}${floor === undefined ? '' : `/${floor}`}.json`,
    undefined,
    withDefaultBrowserFetchIntent(options, 'topic', 'foreground'),
    { requireObject: true }
  );
  if (String(data.id) !== id) throw new Error('linux.do 返回了其他主题');
  if (options.expectPrivateMessage) assertPrivateTopic(data, id, options);
  else if (data.archetype !== 'regular') throw new Error('原站未确认此主题为公开主题，请刷新后重试');
  return data;
}

export async function readLinuxDoReplyTarget(id: string, options: LinuxDoOptions, requirePermission = true) {
  const data = await readLinuxDoActionTopic(id, options);
  const permission = linuxDoReplyPermission(data, options);
  if (requirePermission && permission !== true)
    throw new Error(permission === false ? '当前账号没有此主题的回复权限' : '原站尚未确认此主题的回复权限');
  return data;
}

export async function readLinuxDoReplyEditTarget(
  id: string,
  { commentId, floor }: { commentId: number; floor?: number },
  options: LinuxDoOptions
) {
  if (
    !Number.isSafeInteger(commentId) ||
    commentId <= 0 ||
    (floor !== undefined && (!Number.isSafeInteger(floor) || floor <= 1))
  )
    throw new Error('无法确认 linux.do 编辑目标');
  const readOptions = withDefaultBrowserFetchIntent(options, 'topic', 'foreground');
  const data = await readLinuxDoActionTopic(id, readOptions, floor);
  const posts =
    floor === undefined ? await fetchPosts(id, [commentId], readOptions) : discoursePostStream(data).embeddedPosts;
  const matches = posts.filter((post): post is Record<string, unknown> => isRecord(post) && post.id === commentId);
  const post = matches[0];
  if (
    matches.length !== 1 ||
    !post ||
    (post.topic_id !== undefined && String(post.topic_id) !== id) ||
    !isEditableDiscourseReply(post, floor)
  )
    throw new Error('原站未确认回复身份或编辑权限，草稿会保留。');
}

function linuxDoAccessRequirementFromError(error: unknown): Topic['accessRequirement'] | undefined {
  return error && typeof error === 'object'
    ? (error as { accessRequirement?: Topic['accessRequirement'] }).accessRequirement
    : undefined;
}

// Action responses can carry only metadata. A read needs the cooked field
// (including an explicit empty string), or a separate presentation such as a poll.
function readPostFields(raw: unknown, polls: Reply['polls'], allowUserDeletedPlaceholder?: boolean) {
  if (!isRecord(raw)) return null;
  const fields = discoursePostFields(raw, { allowUserDeletedPlaceholder });
  return typeof raw.cooked === 'string' || fields?.systemAction || fields?.actionCode || polls?.length ? fields : null;
}

function normalizePost(raw: unknown, topicId?: string): Reply | null {
  if (!isRecord(raw) || !belongsToDiscourseTopic(raw, topicId)) {
    return null;
  }
  const polls = discoursePolls(raw);
  const preparedDeletedReply =
    raw.user_deleted === true && !raw.deleted_at
      ? prepareLinuxDoContent(raw.cooked, polls, { checkRenderability: true, role: 'reply', topicId })
      : undefined;
  const fields = readPostFields(raw, polls, preparedDeletedReply?.hasRenderableContent);
  if (!fields) return null;
  const { cookedHtml, ...replyFields } = fields;
  const prepared = preparedDeletedReply || prepareLinuxDoContent(cookedHtml, polls, { role: 'reply', topicId });
  const boostFields = linuxDoBoostFields(raw);
  const needsApproval = raw.needs_category_expert_approval === true;
  const authorLevelLabel = linuxDoLevelLabel(raw);
  return {
    ...replyFields,
    policy: discoursePostPolicy(raw),
    ...(typeof raw.read === 'boolean' ? { serverRead: raw.read } : {}),
    authorAvatar: avatarUrl(raw.avatar_template),
    authorUrl: fields.authorId ? userUrl(fields.authorId) : undefined,
    contentHtml: prepared.preparedContent.contentHtml,
    preparedContent: prepared.preparedContent,
    ...(prepared.quotedPosts.length ? { quotedPosts: prepared.quotedPosts } : {}),
    ...(needsApproval || Object.keys(boostFields).length
      ? {
          siteExtension: {
            ...boostFields,
            ...(needsApproval ? { needsApproval: true } : {})
          }
        }
      : {}),
    ...(authorLevelLabel ? { authorLevelLabel } : {}),
    ...(polls ? { polls } : {})
  };
}

export function linuxDoEditedReplyFromAction(result: unknown, topicId: string, commentId: number): Reply | null {
  if (!isRecord(result) || !isRecord(result.post)) return null;
  const post = result.post;
  if (
    post.id !== commentId ||
    String(post.topic_id) !== topicId ||
    typeof post.post_number !== 'number' ||
    !Number.isSafeInteger(post.post_number) ||
    post.post_number <= 1 ||
    typeof post.cooked !== 'string' ||
    !post.cooked.trim()
  )
    return null;
  try {
    return normalizePost(post, topicId);
  } catch {
    // A body that cannot be rendered does not undo the confirmed write.
    return null;
  }
}

function topicBookmarkFields(data: Record<string, unknown>, topicId: string) {
  if (Array.isArray(data.bookmarks)) {
    let bookmarked = false;
    let bookmarkId: number | undefined;
    for (const entry of data.bookmarks) {
      if (
        !isRecord(entry) ||
        entry.bookmarkable_type !== 'Topic' ||
        String(discoursePostId(entry.bookmarkable_id)) !== topicId
      )
        continue;
      bookmarked = true;
      bookmarkId ??= discoursePostId(entry.id);
    }
    return bookmarkId ? { bookmarkId, bookmarked } : { bookmarked };
  }
  const bookmarkId = discoursePostId(data.bookmark_id);
  if (bookmarkId) return { bookmarkId, bookmarked: true };
  return typeof data.bookmarked === 'boolean' ? { bookmarked: data.bookmarked } : {};
}

function missingFloorCount(posts: readonly unknown[], start = 0) {
  let missing = 0;
  for (let i = start; i < posts.length; i++) {
    const post = posts[i];
    if (isRecord(post) && !discoursePostId(post.post_number)) missing++;
  }
  return missing;
}

function normalizeReplies(posts: readonly unknown[], topicId: string) {
  const replies: Reply[] = [];
  for (const post of posts) {
    const reply = normalizePost(post, topicId);
    if (reply) replies.push(reply);
  }
  return replies;
}

const topicReadDenial = /(?:不可|无权|没有权限)(?:查看|访问|阅读)(?:该|此|本)?主题(?:$|[\s，。！,.!])/u;

async function readTopicJson(id: string, options: LinuxDoOptions, target?: number | unknown[]) {
  const posts = Array.isArray(target);
  const suffix = posts ? '/posts' : target ? `/${target}` : '';
  try {
    return await fetchLinuxDoJson<Record<string, unknown>>(
      `/t/${encodeURIComponent(id)}${suffix}.json`,
      {
        ...(posts
          ? { 'post_ids[]': target.map(String) }
          : options.trackVisit
            ? { track_visit: 'true', forceLoad: 'true' }
            : {}),
        ...((target && !posts) || options.linuxDoAccess?.authenticated ? { include_raw: 'true' } : {})
      },
      options
    );
  } catch (error) {
    const accessRequirement = linuxDoAccessRequirementFromError(error);
    if (!accessRequirement || !(error instanceof Error)) throw error;
    // A batch or targeted floor can be denied independently. Only an explicit
    // topic read restriction can invalidate the opening from those responses.
    if (target && !topicReadDenial.test(accessRequirement.detail ?? '')) throw error;
    const restricted = annotateSourceDiagnosticSummary<TopicDetail>(
      {
        source: 'linuxdo',
        id,
        title: '受限帖子',
        isSummaryPlaceholder: true,
        author: '',
        url: `${BASE_URL}/t/${id}`,
        createdAt: '',
        contentHtml: accessRequirement.detail || error.message || accessRequirement.label,
        replies: [],
        replyCompleteness: 'complete',
        replyHasMore: false,
        replyNextPage: null,
        accessRequirement
      },
      {
        parserVariant: 'access-restricted-topic',
        candidateCount: 1,
        validCount: 1
      }
    );
    throw new RestrictedTopicError(restricted, error);
  }
}

async function topicData(id: string, options: LinuxDoOptions, targetFloor?: number) {
  const data = await readTopicJson(id, options, targetFloor);
  assertDiscourseTopicIdentity(data, id);
  if (options.expectPrivateMessage) assertPrivateTopic(data, id, options);
  return data;
}

export async function getLinuxDoTopic(
  id: string,
  options: LinuxDoOptions & { replyLimit?: number } = {}
): Promise<TopicDetail> {
  try {
    return await readLinuxDoTopic(id, options);
  } catch (error) {
    if (error instanceof RestrictedTopicError) return error.topic;
    throw error;
  }
}

async function readLinuxDoTopic(id: string, options: LinuxDoOptions & { replyLimit?: number }) {
  const data = await topicData(id, options);
  const {
    stream,
    embeddedPosts: posts,
    index,
    pending
  } = discourseReplyStream(data, id, options.pendingReplyDeletions);
  const firstPost = posts[0];
  const firstPostRecord = isRecord(firstPost) ? firstPost : undefined;
  if (firstPostRecord && !belongsToDiscourseTopic(firstPostRecord, id)) throw new Error('Discourse 主题身份不一致');
  const polls = discoursePolls(firstPost);
  const preparedDeletedOpening =
    firstPostRecord?.user_deleted === true && !firstPostRecord.deleted_at
      ? prepareLinuxDoContent(firstPostRecord.cooked, polls, {
          checkRenderability: true,
          role: 'opening',
          topicId: id
        })
      : undefined;
  const firstPostFields = readPostFields(firstPost, polls, preparedDeletedOpening?.hasRenderableContent);
  if (!firstPostFields || discoursePostId(firstPostRecord?.post_number) !== 1) {
    throw new Error('linux.do 主题正文解析失败');
  }
  const categoryMap = await categoryMapForTopics(data, [data], options);
  const topic = normalizeTopic(data, categoryMap, firstPostRecord);
  if (!topic) {
    throw new Error('linux.do 主题不存在');
  }
  const replyLimit = Math.trunc(options.replyLimit || 30);
  const initialReplyPosts = (index?.slots ?? posts.slice(1))
    .slice(0, replyLimit)
    .filter((post) => isRecord(post) && !post.deleted_at && belongsToDiscourseTopic(post, id));
  const fill =
    index?.slots.length && (!index.complete || index.firstIndex !== 1)
      ? await fillEmbeddedReplyWindow(data, id, options, 0, replyLimit)
      : undefined;
  const recovered = fill?.page;
  const replies =
    recovered?.items ?? applyReplyDeletions(normalizeReplies(initialReplyPosts, topic.id), fill?.deletions);
  const totalPosts = index ? stream.length : (topic.replyCount || 0) + 1;
  const consumed = recovered
    ? (recovered.nextOffset ?? totalPosts - 1)
    : index?.firstIndex === 1
      ? Math.min(replyLimit, index.consumed)
      : 0;
  const replyHasMore = totalPosts > consumed + 1;
  const completePage = index?.complete && index.firstIndex === 1 && (!replyHasMore || consumed > 0);
  const boostFields = firstPostRecord && linuxDoBoostFields(firstPostRecord);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  if (options.signal?.aborted) {
    throw new RequestCanceledError();
  }
  const preparedContent =
    preparedDeletedOpening?.preparedContent ||
    prepareLinuxDoContent(firstPostFields.cookedHtml, polls, {
      role: 'opening',
      topicId: topic.id
    }).preparedContent;
  const result = {
    ...topic,
    ...(pending.length && { pendingReplyDeletions: pending, replyCount: totalPosts - 1 }),
    ...(topic.isPrivateMessage && options.linuxDoAccess?.identityKey && options.linuxDoAccess.sessionEpoch !== undefined
      ? {
          privateMessageScope: {
            identityKey: options.linuxDoAccess.identityKey,
            sessionEpoch: options.linuxDoAccess.sessionEpoch
          }
        }
      : {}),
    canCreatePost: linuxDoReplyPermission(data, options),
    postType: firstPostFields.postType,
    policy: discoursePostPolicy(firstPost),
    accessRequirement: undefined,
    mediaReferrer: { documentUrl: topic.url },
    contentHtml: preparedContent.contentHtml,
    preparedContent,
    replies,
    replyCompleteness:
      recovered || (completePage && replies.length === initialReplyPosts.length)
        ? ('complete' as const)
        : ('partial' as const),
    ...(!recovered && index && replyHasMore && !completePage
      ? { replyPreview: embeddedReplyPreview(replies, index.positions, replyLimit, 'oldest') }
      : {}),
    replyHasMore,
    replyNextPage: replyHasMore ? Math.floor(consumed / Math.max(1, replyLimit)) + 1 : null,
    replyNextOffset: replyHasMore ? consumed : null,
    ...(firstPostFields.commentId ? { commentId: firstPostFields.commentId } : {}),
    canEdit:
      firstPostFields.canEdit === true ||
      (isRecord(data.details) && (data.details.can_edit === true || data.details.can_edit_tags === true)),
    ...(firstPostFields.likeCount === undefined ? {} : { likeCount: firstPostFields.likeCount }),
    ...(firstPostFields.liked === undefined ? {} : { liked: firstPostFields.liked }),
    ...(firstPostFields.canLike === undefined ? {} : { canLike: firstPostFields.canLike }),
    ...(polls ? { polls } : {}),
    ...(firstPostFields.reactionSummary ? { reactionSummary: firstPostFields.reactionSummary } : {}),
    ...('currentUserReaction' in firstPostFields ? { currentUserReaction: firstPostFields.currentUserReaction } : {}),
    ...(boostFields && Object.keys(boostFields).length ? { siteExtension: boostFields } : {}),
    ...topicBookmarkFields(data, topic.id)
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'discourse-topic',
    candidateCount: posts.length,
    validCount: 1 + replies.length,
    missingFloorCount: missingFloorCount(posts, 1)
  });
}

async function fetchPosts(id: string, postIds: unknown[], options: LinuxDoOptions) {
  const data = await readTopicJson(id, options, postIds);
  return discoursePostStream(data).embeddedPosts;
}

export function linuxDoPrivateReadFloor(value: unknown) {
  return value === 0 || value === null ? 0 : discoursePostId(value);
}

export async function getLinuxDoConversationPage(
  id: string,
  options: LinuxDoOptions & { beforePostId?: string } = {}
): Promise<{
  topic: Topic;
  items: Reply[];
  olderCursor: string | null;
  lastReadPostNumber?: number;
  postIds: ReadonlySet<number>;
}> {
  const beforePostId = options.beforePostId;
  const cursor = beforePostId === undefined ? undefined : discoursePostId(beforePostId);
  if (beforePostId !== undefined && cursor === undefined) {
    throw new Error('私信历史游标不正确');
  }
  options = withDefaultBrowserFetchIntent(options, 'topic', 'foreground');
  const data = await topicData(id, { ...options, expectPrivateMessage: true, trackVisit: false, trackView: false });
  const { stream: rawStream, embeddedPosts } = discoursePostStream(data);
  // Numeric stream IDs need no decimal round trip. Canonical string IDs share
  // the same duplicate check, including IDs outside the displayed window.
  const seen = new Set<number>();
  let end = beforePostId === undefined ? rawStream.length : -1;
  for (const rawId of rawStream) {
    const postId = discoursePostId(rawId);
    if (postId === undefined || seen.has(postId)) {
      throw new Error('私信历史列表不完整，请刷新会话后重试');
    }
    if (postId === cursor) end = seen.size;
    seen.add(postId);
  }
  if (!seen.size) throw new Error('私信历史列表不完整，请刷新会话后重试');
  if (end < 0) throw new Error('私信历史游标已变化，请刷新会话后重试');
  const start = Math.max(0, end - 30);
  const ids = rawStream.slice(start, end).map(String);
  // Embedded posts can lie outside the window. A fetched batch must fill only missing slots.
  const byId = new Map<string, Record<string, unknown> | null>();
  for (const postId of ids) byId.set(postId, null);
  const fill = (posts: unknown[], source: 'embedded' | 'fetched') => {
    for (const raw of posts) {
      const post = isRecord(raw) ? raw : null;
      const postId = String(post?.id);
      if (source === 'embedded' && !byId.has(postId)) continue;
      if (!post || byId.get(postId) !== null) throw new Error('私信历史内容不完整，请重试');
      byId.set(postId, post);
    }
  };
  fill(embeddedPosts, 'embedded');
  const missingIds = ids.filter((postId) => byId.get(postId) === null);
  if (missingIds.length) fill(await fetchPosts(id, missingIds, options), 'fetched');

  const items: Reply[] = [];
  for (const [postId, raw] of byId) {
    if (!raw) throw new Error('私信历史内容不完整，请重试');
    if (raw.deleted_at) continue;
    const reply = normalizePost(raw, id);
    if (!reply && raw.user_deleted === true) continue;
    if (
      !reply ||
      String(reply.commentId) !== postId ||
      (!reply.systemAction && !reply.actionCode && !reply.polls?.length && !hasRenderableHtmlContent(reply.contentHtml))
    )
      throw new Error('私信历史内容不完整，请重试');
    items.push(reply);
  }
  const topic = normalizeTopic(data, categoryMapFromData(data));
  if (!topic) throw new Error('私信会话信息不完整');
  return {
    topic: { ...topic, canCreatePost: linuxDoReplyPermission(data, options) },
    items,
    olderCursor: start > 0 ? ids[0]! : null,
    postIds: seen,
    lastReadPostNumber: linuxDoPrivateReadFloor(data.last_read_post_number)
  };
}

function replyMetadata(data: Record<string, unknown>) {
  const reading = discourseReadingFromJson(data);
  return {
    ...(data.archetype === 'private_message' ? { isPrivateMessage: true } : {}),
    ...(reading ? { reading } : {})
  };
}

export async function getLinuxDoReplies(
  id: string,
  options: LinuxDoOptions & {
    order: ReplyOrder;
    position: ReplyWindowPosition;
    limit?: number;
  }
): Promise<RepliesResponse> {
  const limit = options.limit || 30;
  if (options.position.kind === 'target') {
    let targetFloor = options.position.target.floor;
    const targetCommentId = options.position.target.commentId;
    if (targetCommentId !== undefined) {
      if (!Number.isSafeInteger(targetCommentId) || targetCommentId <= 0) throw new Error('linux.do 目标评论不正确');
      const posts = await fetchPosts(id, [targetCommentId], options);
      const matches = posts.filter(
        (post) => isRecord(post) && post.id === targetCommentId && belongsToDiscourseTopic(post, id)
      );
      if (matches.length !== 1) throw new Error('linux.do 目标楼层未找到');
      targetFloor = discoursePostId((matches[0] as Record<string, unknown>).post_number);
    }
    if (!Number.isSafeInteger(targetFloor) || targetFloor! <= 0) {
      throw new Error('linux.do 目标楼层不正确');
    }
    const data = await topicData(id, options, targetFloor);
    const { posts, positions, ...window } = discourseReplyWindow(data, limit, id, options.pendingReplyDeletions);
    const matchesTarget = (reply: Reply) =>
      targetCommentId === undefined ? reply.floor === targetFloor : reply.commentId === targetCommentId;
    const fill =
      window.completeness === 'partial'
        ? await fillEmbeddedReplyWindow(data, id, options, window.currentOffset, limit)
        : undefined;
    if (fill?.page?.items.some(matchesTarget)) return orientReplyWindow(fill.page, options.order);
    const items = applyReplyDeletions(normalizeReplies(posts, id), fill?.deletions);
    if (!items.some(matchesTarget) && !options.position.target.readingResume) {
      const error = new Error('linux.do 目标楼层未找到');
      throw fill?.deletions?.size ? withReplyDeletions(error, fill.deletions) : error;
    }
    if (!posts.length && window.hasMore) {
      return readLinuxDoStreamReplies(data, id, options, { kind: 'start' }, limit);
    }
    const complete = items.length === posts.length && window.completeness === 'complete';
    const chronological = annotateSourceDiagnosticSummary(
      {
        items,
        ...window,
        ...replyMetadata(data),
        completeness: complete ? ('complete' as const) : ('partial' as const),
        ...(!complete && window.hasMore
          ? {
              preview: embeddedReplyPreview(items, positions, window.currentOffset + limit, options.order)
            }
          : {})
      },
      {
        parserVariant: 'discourse-near-replies',
        candidateCount: posts.length,
        validCount: items.length,
        missingFloorCount: missingFloorCount(posts)
      }
    );
    return orientReplyWindow(chronological, options.order);
  }
  const data = await topicData(id, options);
  return readLinuxDoStreamReplies(data, id, options, options.position, limit);
}

function embeddedReplyPreview(
  items: Reply[],
  positions: ReadonlyMap<number, number>,
  endOffset: number,
  order: ReplyOrder
): NonNullable<RepliesResponse['preview']> {
  const beyond = items.flatMap(({ commentId }) => {
    const position = commentId && positions.get(commentId);
    return commentId && position && position - 1 >= endOffset ? [{ commentId, offset: position - 1 }] : [];
  });
  return { edge: order === 'oldest' ? 'end' : 'start', ...(beyond.length ? { beyond } : {}) };
}
// The stream defines the requested window. An embedded post beyond its
// boundary belongs to a later page and need not occur in this response.
async function fillEmbeddedReplyWindow(
  data: Record<string, unknown>,
  id: string,
  options: LinuxDoOptions,
  offset: number,
  limit: number
) {
  if (limit < 1) return;
  const position: ReplyWindowPosition = {
    kind: 'cursor',
    offset,
    page: Math.floor(offset / limit) + 1,
    requireComplete: true
  };
  try {
    const page = await readLinuxDoStreamReplies(data, id, { ...options, order: 'oldest' }, position, limit);
    return { page };
  } catch (error) {
    if (options.signal?.aborted) throw new RequestCanceledError();
    if (
      error instanceof RequestCanceledError ||
      error instanceof RestrictedTopicError ||
      error instanceof LinuxDoCloudflareError ||
      (isRecord(error) && error.status === 401)
    )
      throw error;
    return { deletions: replyDeletionsFromError(error) };
  }
}

function confirmedDeletions(posts: unknown[], topicId: string, items?: Reply[]) {
  const changes = new Map<number, Reply | null>();
  for (const post of posts) {
    if (!isRecord(post) || (!post.deleted_at && post.user_deleted !== true)) continue;
    const id = discoursePostId(post.id);
    if (id) changes.set(id, !items && !post.deleted_at ? normalizePost(post, topicId) : null);
  }
  // A server-rendered deletion placeholder replaces the prior body.
  if (items && changes.size)
    for (const item of items) if (item.commentId && changes.has(item.commentId)) changes.set(item.commentId, item);
  return changes;
}

async function readLinuxDoStreamReplies(
  data: Awaited<ReturnType<typeof topicData>>,
  id: string,
  options: LinuxDoOptions & { order: ReplyOrder },
  position: Exclude<ReplyWindowPosition, { kind: 'target' }>,
  limit: number
): Promise<RepliesResponse> {
  const { stream, embeddedPosts, index } = discourseReplyStream(data, id, options.pendingReplyDeletions);
  if (!index) throw new Error('Discourse 回复列表不完整，请刷新后重试');
  const { postIds, ...windowState } = discourseStreamReplyWindow(stream, {
    limit,
    order: options.order,
    position
  });
  const missing = new Set(postIds.map(String));
  const posts: unknown[] = [];
  for (const post of embeddedPosts) {
    if (!missing.size) break;
    if (!isRecord(post) || !belongsToDiscourseTopic(post, id)) continue;
    if (!post.deleted_at) {
      if ((discoursePostId(post.post_number) ?? 0) <= 1) continue;
      if (typeof post.cooked !== 'string' && post.user_deleted !== true && !readPostFields(post, discoursePolls(post)))
        continue;
    }
    if (missing.delete(String(post.id))) posts.push(post);
  }
  if (missing.size) {
    let loaded: unknown[];
    try {
      loaded = await fetchPosts(
        id,
        postIds.filter((postId) => missing.has(String(postId))),
        options
      );
    } catch (error) {
      if (!(error instanceof Error) || error instanceof RequestCanceledError || error instanceof RestrictedTopicError)
        throw error;
      const deletions = confirmedDeletions(posts, id);
      throw deletions.size ? withReplyDeletions(error, deletions) : error;
    }
    if (loaded.some((post) => isRecord(post) && !belongsToDiscourseTopic(post, id)))
      throw new Error('Discourse 主题身份不一致');
    posts.push(...loaded);
  }
  const { covered, visiblePostIds } = discourseReplyCoverage(posts, postIds);
  const normalizedItems = normalizeReplies(posts, id);
  const items = discourseRepliesInStreamOrder(normalizedItems, visiblePostIds, options.order);
  const complete = covered === postIds.length && items.length === visiblePostIds.length;
  const deletions = confirmedDeletions(posts, id, items);
  // A sparse preview still requires the complete interval to advance its
  // cursor. A confirmed deletion is independent of gaps in other slots.
  if (position.kind === 'cursor' && position.requireComplete) {
    const ascending = options.order === 'oldest' ? items : [...items].reverse();
    if (!complete || ascending.some((item, i) => !item.floor || item.floor <= (ascending[i - 1]?.floor ?? 1))) {
      throw withReplyDeletions(new Error('Discourse 回复窗口不完整，请刷新后重试'), deletions);
    }
  }
  const deleted = [...deletions].flatMap(([id, placeholder]) => (placeholder ? [] : [id]));
  let partialReplyIds: number[] | undefined;
  if (!complete) {
    partialReplyIds = postIds.map(discoursePostId).filter((id): id is number => !!id && deletions.get(id) !== null);
    if (options.order === 'newest') partialReplyIds.reverse();
  }
  const result = {
    items,
    ...windowState,
    ...(partialReplyIds && { partialReplyIds }),
    ...(deleted.length && { deletedReplyIds: deleted }),
    ...(options.pendingReplyDeletions?.length && { excludedCommentIds: options.pendingReplyDeletions }),
    ...replyMetadata(data),
    completeness: complete ? ('complete' as const) : ('partial' as const)
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'discourse-replies',
    candidateCount: postIds.length,
    validCount: items.length,
    isExpectedEmpty: complete && items.length === 0,
    missingFloorCount: missingFloorCount(posts)
  });
}

export async function getLinuxDoReply(id: string, floor: number, options: LinuxDoOptions = {}): Promise<Reply> {
  options = withDefaultBrowserFetchIntent(options, 'topic', 'foreground');
  if (!Number.isSafeInteger(floor) || floor < 1) throw new Error('引用楼层不正确');
  const data = await topicData(id, options, floor);
  const { embeddedPosts: posts } = discoursePostStream(data);
  const matches = posts.filter((post) => isRecord(post) && post.post_number === floor);
  const reply = matches.length === 1 ? normalizePost(matches[0], id) : null;
  if (!reply) {
    throw new Error('引用楼层未找到');
  }
  return annotateSourceDiagnosticSummary(reply, {
    parserVariant: 'fetched-reply',
    candidateCount: posts.length,
    validCount: 1,
    missingFloorCount: missingFloorCount(posts)
  });
}
