import { isCancelledError, notifyManager, type Query, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { accountUserIdentityKey } from '@/domain/session/siteSessionState';
import { removeFeedTopic } from '@/domain/forum/feed';
import type { RepliesResponse, TopicDetail, Source } from '@/domain/forum/models';
import {
  applyPollVoteToTopic,
  applyPollVoteToReplies,
  type PollVotePatch,
  type PostVote,
  type NodeSeekPollPatch
} from '@/domain/forum/topicActionState';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import type { WriteOwner } from './forumWrites';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  getQueryEntry,
  mapQueryPages,
  markQueryStale,
  projectQueryData,
  projectReadResult
} from '@/platform/query/queryEntry';
import {
  authenticatedTopicViews,
  forumReplyWindowKeys,
  type ReplyWindowScope,
  forumQueryKeys,
  forumQueryScopes,
  topicListFor
} from '@/platform/query/serverState';
import { removeSearchHit } from './searchPages';
import { withoutAuthorTopic } from './userActivity';

function hasInlineTopics(data: unknown) {
  return !!data && typeof data === 'object' && 'inlineTopics' in data && !!data.inlineTopics;
}

export function invalidateTopicLists(client: QueryClient, owner: WritableSessionTicket, receipt: 'posted' | 'saved') {
  void client.invalidateQueries({
    queryKey: forumQueryKeys.all,
    refetchType: receipt === 'posted' ? 'active' : 'none',
    predicate: ({ queryKey, state }) => {
      const kind = topicListFor(queryKey, owner);
      if (kind === 'profile') return hasInlineTopics(state.data);
      return kind === 'feed' || kind === 'topics' || (receipt === 'saved' && (kind === 'pages' || kind === 'preview'));
    }
  });
}

// Start the verification visit at page one even after a previous empty list.
export function discardYaohuoUserTopics(client: QueryClient, sessionEpoch: number, userId: string) {
  const user = forumQueryScopes.user('yaohuo', sessionEpoch, userId);
  client.removeQueries({
    queryKey: user,
    predicate: ({ queryKey, state }) =>
      queryKey[user.length] === 'topics' || (queryKey.length === user.length && hasInlineTopics(state.data))
  });
}

export function removeDeletedYaohuoTopic(
  client: QueryClient,
  { sessionEpoch, topicId, authorId }: { sessionEpoch: number; topicId: string; authorId: string }
) {
  const source = 'yaohuo';
  const owner = { source, sessionEpoch, identityKey: accountUserIdentityKey(source, authorId) } as const;
  const target = { source, id: topicId } as const;
  const remove =
    <Data>(transform: (data: Data) => Data) =>
    (key: QueryKey) =>
      projectQueryData(client, key, transform, 'deleted:' + topicId);
  const search = removeSearchHit(target);
  const author = withoutAuthorTopic(target);
  const project = {
    feed: remove(mapQueryPages(removeFeedTopic(target))),
    pages: remove(search.pages),
    preview: remove(search.preview),
    profile: remove(author.profile),
    topics: remove(author.topics),
    refresh: remove(author.refresh)
  };
  notifyManager.batch(() => {
    client.removeQueries({ queryKey: forumQueryScopes.topic(source, sessionEpoch, topicId) });
    client.removeQueries({ queryKey: forumQueryScopes.quotes(source, sessionEpoch, topicId) });
    for (const { queryKey } of client.getQueryCache().findAll({ queryKey: forumQueryKeys.all })) {
      const kind = topicListFor(queryKey, owner);
      if (kind) project[kind](queryKey);
    }
  });
}

// Readers of the same opening share a single flight. Releasing the last
// reader only stops its own batch, never a newer prefetch for the same key.
type OpeningRead = { confirm: (id: string) => void; stop: () => void };
const openingReads = new WeakMap<Query<TopicDetail>, OpeningRead & { readId: number; readers: number }>();

export function retainOpeningRead(query: Query<TopicDetail>, readId: number, start: () => OpeningRead) {
  if (query.state.data?.pendingOpening?.readId !== readId) return;
  let active = openingReads.get(query);
  if (active?.readId !== readId) {
    active?.stop();
    active = { ...start(), readId, readers: 0 };
    openingReads.set(query, active);
  }
  active.readers++;
  return () => {
    if (--active.readers || openingReads.get(query) !== active) return;
    openingReads.delete(query);
    active.stop();
  };
}

export function reconcileNodeSeekPoll(client: QueryClient, ticket: WriteOwner, patch: NodeSeekPollPatch) {
  if (ticket.source !== 'nodeseek') return;
  publishPoll(
    client,
    authenticatedTopicViews(client, ticket.source, ticket.sessionEpoch),
    ticket.source,
    'nodeseek:' + patch.kind + ':' + patch.pollId,
    patch
  );
}

export function reconcilePostVote(
  client: QueryClient,
  scope: ReplyWindowScope & { source: Source; actionKey: string },
  patch: PostVote
) {
  const { detailKey, source, actionKey } = scope;
  publishPoll(
    client,
    {
      details: [detailKey, forumQueryKeys.openingRefresh(detailKey)],
      replies: forumReplyWindowKeys(client, scope).includingStaged
    },
    source,
    actionKey,
    patch
  );
}

// Ordinary polls belong to a post, NodeSeek ballots to the account across topics.
// Once the audience is known, all receipts follow the same publication path.
function publishPoll(
  client: QueryClient,
  views: { details: QueryKey[]; replies: QueryKey[] },
  source: Source,
  target: string,
  patch: PollVotePatch
) {
  const updateDetail = (detail: TopicDetail) => applyPollVoteToTopic(detail, patch);
  const updateWindow = mapQueryPages((page: RepliesResponse) => {
    const items = applyPollVoteToReplies(page.items, patch, source);
    return items === page.items ? page : { ...page, items };
  });
  notifyManager.batch(() => {
    // A refresh may remove the poll altogether, even if a prior page read
    // left the opening stale. Apply only to cards the refresh still contains.
    for (const key of views.details) {
      projectQueryData(client, key, updateDetail, target, 'finish');
      const query = getQueryEntry<TopicDetail>(client, key);
      if (query && 'kind' in patch) openingReads.get(query)?.confirm(patch.pollId);
    }
    for (const key of views.replies) projectQueryData(client, key, updateWindow, target, 'finish');
  });
}

export function assertTopicContent(loaded: TopicDetail, refreshing: boolean) {
  if (sourceDiagnosticSummary(loaded)?.isParseEmpty && !loaded.accessRequirement) {
    throw new Error(refreshing ? '主题内容解析为空，刷新失败，仍显示上次内容' : '主题内容解析为空，无法显示，请重试。');
  }
}

export function restrictTopic(client: QueryClient, scope: ReplyWindowScope, detail?: TopicDetail) {
  const { detailKey: key } = scope;
  if (detail) {
    // An older opening fetch may outlive its navigation intent.
    void client.cancelQueries({ queryKey: key, exact: true });
    client.setQueryData(key, detail);
  }
  for (const queryKey of forumReplyWindowKeys(client, scope).includingStaged) {
    client.removeQueries({ queryKey, exact: true });
  }
}

function replaceOpening(current: TopicDetail, fresh: TopicDetail): TopicDetail {
  return {
    ...current,
    title: fresh.title,
    category: fresh.category,
    categoryId: fresh.categoryId,
    tags: fresh.tags,
    contentHtml: fresh.contentHtml,
    preparedContent: fresh.preparedContent,
    excerpt: fresh.excerpt,
    mediaReferrer: fresh.mediaReferrer,
    accessRequirement: fresh.accessRequirement,
    ...(fresh.source === 'yaohuo' && {
      yaohuoContinuation: fresh.yaohuoContinuation,
      editHistory: fresh.editHistory,
      canEdit: fresh.canEdit,
      yaohuoManagement: fresh.yaohuoManagement,
      closed: fresh.closed
    }),
    polls: fresh.polls,
    pendingOpening: fresh.pendingOpening,
    policy:
      current.policy?.postId === fresh.policy?.postId && current.policy?.version === fresh.policy?.version
        ? current.policy
        : fresh.policy
  };
}

export async function refreshTopicOpening(
  client: QueryClient,
  key: ReturnType<typeof forumQueryKeys.topic>,
  isCurrent: () => boolean,
  load: (previous: TopicDetail, signal: AbortSignal) => Promise<TopicDetail>
) {
  const entry = getQueryEntry<TopicDetail>(client, key);
  if (!entry || !isCurrent()) return;
  const previous = entry.state.data;
  const refresh = forumQueryKeys.openingRefresh(key);
  client.removeQueries({ queryKey: refresh, exact: true });
  // A confirmed edit supersedes the old read. Keep its live interactions, replies and read time.
  const cancelled = entry.cancel({ revert: true });
  // A new page can only be appended to the corresponding saved first page.
  if (previous?.yaohuoContinuation) {
    projectQueryData<TopicDetail>(client, key, (current) => ({ ...current, yaohuoContinuation: undefined }));
  }
  markQueryStale(client, key);
  const ownsRead = () => isCurrent() && client.getQueryCache().get(entry.queryHash) === entry;
  try {
    if (!previous) {
      await cancelled;
      if (ownsRead())
        await client.refetchQueries(
          { queryKey: key, exact: true, type: 'active' },
          { throwOnError: true, cancelRefetch: false }
        );
      return;
    }
    await client.query({
      queryKey: refresh,
      gcTime: 0,
      networkMode: 'always',
      retry: false,
      queryFn: async ({ signal }) => {
        await cancelled;
        if (signal.aborted || !ownsRead()) return null;
        const fresh = await load(previous, signal);
        if (signal.aborted || !ownsRead()) return null;
        if (entry.state.data?.accessRequirement && entry.state.data !== previous) return null;
        if (fresh.id !== previous.id || fresh.source !== previous.source) throw new Error('主题与保存目标不匹配');
        assertTopicContent(fresh, true);
        if (fresh.accessRequirement) {
          restrictTopic(client, { detailKey: key, repliesReadPlanScope: key[3].readPlanScope }, fresh);
          return null;
        }
        const projected = projectReadResult(client, refresh, fresh);
        projectQueryData<TopicDetail>(client, key, (current) => replaceOpening(current, projected));
        return null;
      }
    });
  } catch (error) {
    if (!isCancelledError(error) && ownsRead()) throw error;
  }
}
