import { createListOccurrenceCounter } from '@/domain/forum/feed';
import { nextPagePosition } from '@/domain/forum/pagination';
import type { LinuxDoSearchContinuation, SearchTopic, Source, SourceErrorKind } from '@/domain/forum/models';
import { topicKey } from '@/domain/reader/readerData';
import type { AuthNotice } from '@/domain/session/siteSessionPrompts';

export type SearchGroup = {
  source: Source;
  label: string;
  items: SearchTopic[];
  noMatches?: true;
  externalSearchUrl?: string;
  error?: string;
  errorKind?: SourceErrorKind | 'invalid-query';
  authNotice?: AuthNotice;
  loading?: boolean;
  loadingMore?: boolean;
  retainedResults?: { retryPage: number | null };
  settled?: boolean;
  hasMore?: boolean;
  nextPage?: number | null;
  nextCursor?: string | null;
  timedOut?: true;
  continuation?: LinuxDoSearchContinuation;
};

type RemoteSearchAction =
  | { type: 'yaohuo-login'; message: string }
  | { type: 'yaohuo-verification'; message: string }
  | { type: 'nodeseek-verification'; message: string }
  | { type: 'linuxdo-verification'; message: string };

export type RemoteSearchSourceResult =
  | { kind: 'success'; group: SearchGroup }
  | { kind: 'failed'; group: SearchGroup }
  | { kind: 'action-required'; group: SearchGroup; action: RemoteSearchAction };

export type SearchListItem =
  | { type: 'recentHeader' }
  | { type: 'recentSearch'; query: string }
  | { type: 'groupHeader'; group: SearchGroup; meta: string }
  | { type: 'externalSearch'; group: SearchGroup; url: string }
  | { type: 'groupAuthNotice'; group: SearchGroup }
  | { type: 'groupError'; group: SearchGroup }
  | { type: 'groupLoading'; group: SearchGroup }
  | { type: 'groupEmpty'; group: SearchGroup }
  | { type: 'groupLoadMore'; group: SearchGroup; page: number }
  | { type: 'groupPageStatus'; group: SearchGroup; page: number }
  | { type: 'topic'; topic: SearchTopic; groupSource?: Source; key: string };

export function searchGroupRetryPage(group: SearchGroup) {
  return group.retainedResults ? group.retainedResults.retryPage : (group.nextPage ?? null);
}

function searchGroupMeta(group: SearchGroup, paginationError: boolean) {
  const { items, error, errorKind } = group;
  const cached = items.length > 0 && (!error || group.retainedResults);
  if (group.loading) return cached ? `${items.length} 条 · 刷新中` : '搜索中';
  if (group.settled === false) return '等待账号状态';
  if (!error) return `已载入 ${items.length} 条`;
  if (errorKind === 'invalid-query') return '请修改搜索词';
  if (paginationError) return `${items.length} 条 · 加载失败`;
  if (errorKind === 'verification-required') return '需验证';
  if (group.authNotice?.message === error) {
    if (errorKind === 'login-expired') return '登录失效';
    if (errorKind === 'login-required') return '需登录';
  }
  return cached ? `${items.length} 条 · 刷新失败` : '请求失败';
}

export function searchGroupEmptyText(group: SearchGroup) {
  return `${group.label} 没有匹配结果`;
}

export function nextSearchPage(response: Pick<SearchGroup, 'hasMore' | 'nextPage'>, page: number) {
  return nextPagePosition(response, { page })?.page;
}

export function buildSearchListItems({
  groups,
  mode
}: {
  groups: SearchGroup[];
  mode: 'overview' | 'source';
}): SearchListItem[] {
  const items: SearchListItem[] = [];
  for (const group of groups) {
    const paginationError = Boolean(group.error && searchGroupRetryPage(group));
    const hasTopics = group.items.length > 0 && (!group.error || paginationError || group.retainedResults);
    const showAuthNotice = group.authNotice && group.authNotice.tone !== 'neutral';
    const showError = paginationError || !showAuthNotice || group.authNotice?.message !== group.error;
    const canOpenExternal = group.externalSearchUrl && !group.error && !group.loading && group.settled !== false;
    if (mode === 'overview' && !canOpenExternal) {
      items.push({ type: 'groupHeader', group, meta: searchGroupMeta(group, paginationError) });
    }
    if (showAuthNotice) items.push({ type: 'groupAuthNotice', group });
    if (group.error && !paginationError && !hasTopics) {
      if (showError) items.push({ type: 'groupError', group });
      continue;
    }
    if (group.loading && !hasTopics) {
      items.push({ type: 'groupLoading', group });
      continue;
    }
    if (group.settled === false) continue;
    if (group.externalSearchUrl) {
      items.push({ type: 'externalSearch', group, url: group.externalSearchUrl });
      continue;
    }
    const nextPage =
      mode === 'source' && hasTopics && group.hasMore && !group.error && !group.loading && group.nextPage;
    const continueBeforeRelated =
      nextPage && group.source === 'linuxdo' && group.items.every((topic) => topic.isAiGenerated);
    if (continueBeforeRelated) items.push({ type: 'groupEmpty', group });
    const count = mode === 'overview' ? Math.min(2, group.items.length) : group.items.length;
    const occurrence = createListOccurrenceCounter();
    for (let index = 0; index < count; index++) {
      const topic = group.items[index];
      items.push({
        type: 'topic',
        topic,
        groupSource: group.source,
        key: `topic:${group.source}:${topicKey(topic)}:${occurrence(topic)}`
      });
    }
    if (group.loading) {
      if (mode === 'source') items.push({ type: 'groupLoading', group });
    } else if (group.error) {
      if (showError) items.push({ type: 'groupError', group });
    } else if (!hasTopics) {
      items.push({ type: 'groupEmpty', group });
    } else if (nextPage && !continueBeforeRelated) {
      items.push({ type: 'groupLoadMore', group, page: nextPage });
    }
  }
  return items;
}
