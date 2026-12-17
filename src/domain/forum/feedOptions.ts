import { sourceCatalog, sourceValues } from './sourceCatalog';
import type {
  Category,
  DiscourseFeedFilter,
  FeedFilterSource,
  FeedFilterState,
  FeedSource,
  NodeSeekFeedFilter,
  Source,
  SourceFeedFilter,
  V2exFeedFilter
} from './models';
import type { ReadingFilter } from './feed';

type FeedFilterKind = (typeof sourceCatalog)[Source]['feedFilter'];

// The banner loads one 30-row page. Keep a second page of candidates for unavailable topics.
export const LINUX_DO_FEED_PAGE_SIZE = 30;
export const LINUX_DO_NEW_TOPIC_LIMIT = 2 * LINUX_DO_FEED_PAGE_SIZE;

export const feedReadingFilterItems = [
  { value: 'all', label: '全部' },
  { value: 'unread', label: '未读' },
  { value: 'read', label: '已读' },
  { value: 'favorite', label: '收藏' }
];

type FilterItem<Value extends SourceFeedFilter> = { value: Value; label: string };
const discourseMainFilters: FilterItem<DiscourseFeedFilter>[] = [
  { value: 'latest', label: '最新' },
  { value: 'hot', label: '热门' }
];
const discourseNewFilters: FilterItem<DiscourseFeedFilter>[] = [
  { value: 'new-all', label: '所有' },
  { value: 'new-topics', label: '话题' },
  { value: 'new-replies', label: '回复' }
];

export const feedDiscourseFilterItems = [
  ...discourseMainFilters,
  ...discourseNewFilters.map(({ value, label }) => ({ value, label: `新·${label}` }))
];

const feedNodeSeekFilterItems: FilterItem<NodeSeekFeedFilter>[] = [
  { value: 'postTime', label: '新帖子' },
  { value: 'replyTime', label: '新评论' }
];

const feedV2exFilterItems: FilterItem<V2exFeedFilter>[] = [
  { value: 'all', label: '全部' },
  { value: 'latest', label: '最新' },
  { value: 'hot', label: '最热' }
];

export const defaultFeedFilters: FeedFilterState = { v2ex: 'all', linuxdo: 'latest', nodeseek: 'postTime' };

export function defaultFeedFilterFor(source: FeedFilterSource, category = ''): SourceFeedFilter {
  return source === 'nodeseek' && category ? 'replyTime' : defaultFeedFilters[source];
}

type FeedFilterMenuGroup = {
  title?: string;
  items: FilterItem<SourceFeedFilter>[];
};

const discourseFilterMenuGroups: FeedFilterMenuGroup[] = [
  { items: discourseMainFilters },
  { title: '新', items: discourseNewFilters }
];

const feedMenus: Record<FeedFilterKind, { items: FeedFilterMenuGroup['items']; groups: FeedFilterMenuGroup[] }> = {
  discourse: { items: feedDiscourseFilterItems, groups: discourseFilterMenuGroups },
  nodeseek: { items: feedNodeSeekFilterItems, groups: [{ items: feedNodeSeekFilterItems }] },
  v2ex: { items: feedV2exFilterItems, groups: [{ items: feedV2exFilterItems }] },
  none: { items: [], groups: [] }
};

function feedMenu(source: FeedSource) {
  return feedMenus[source === 'all' ? 'none' : sourceCatalog[source].feedFilter];
}

export function feedFilterMenuGroupsFor(source: FeedSource) {
  return feedMenu(source).groups;
}

export function feedFilterItems(source: FeedSource) {
  return feedMenu(source).items;
}

export function feedFilterLabel(source: FeedSource, value?: SourceFeedFilter) {
  const items = feedFilterItems(source);
  return items.find((item) => item.value === value)?.label || items[0]?.label || '';
}

export function shouldUseFeedFilter(source: FeedSource, category = '') {
  if (source === 'all') {
    return false;
  }
  const filterKind = sourceCatalog[source].feedFilter;
  return filterKind === 'discourse' || filterKind === 'nodeseek' || (filterKind === 'v2ex' && !category);
}

export function shouldUseReadingFilter(source: FeedSource) {
  return source === 'all';
}

export function shouldAllowFeedRemotePagination(source: FeedSource, readingFilter: ReadingFilter) {
  return source !== 'all' || readingFilter === 'all';
}

export function shouldLoadCategoriesForSource(categories: Category[], source: FeedSource) {
  return source !== 'all' && !categories.some((category) => category.source === source);
}

export function feedCategoriesBySource(categories: readonly Category[]) {
  const groups = new Map<FeedSource, { value: string; label: string }[]>();
  for (const source of sourceValues) groups.set(source, [{ value: '', label: '全部' }]);
  for (const { source, id, name } of categories) {
    groups.get(source)?.push({ value: id, label: name });
  }
  return groups;
}
