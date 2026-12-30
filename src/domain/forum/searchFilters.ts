import type { SearchSort } from './feed';
import type { Category, SearchResponse, SearchTopic, Source } from './models';

type SearchTimeRange = 'all' | 'day' | 'week' | 'month' | 'year';
type SearchTextScope = 'all' | 'title';
type SearchKeywordOperator = 'or' | 'and';
type DiscourseSearchOrder = 'relevance' | 'latest';
type DiscourseTagMatch = 'any' | 'all';
export type DiscourseVisitedFilter = 'seen' | 'bookmarks' | 'likes' | 'posted' | 'created';
type DiscourseSearchStatus =
  '' | 'open' | 'closed' | 'public' | 'archived' | 'noreplies' | 'single_user' | 'solved' | 'unsolved';
type DiscourseDateRelation = 'before' | 'after';
type NodeSeekSearchSort = 'replyTime' | 'postTime';

type V2exSearchFilter = {
  source: 'v2ex';
  sort: SearchSort;
  timeRange: SearchTimeRange;
  node: string;
  username: string;
  operator: SearchKeywordOperator;
};

export type DiscourseSearchFilter = {
  source: 'linuxdo';
  scope: SearchTextScope;
  category: string;
  tags: string[];
  tagMatch: DiscourseTagMatch;
  username: string;
  visited: DiscourseVisitedFilter[];
  timeRange: SearchTimeRange;
  dateRelation: DiscourseDateRelation;
  date: string;
  minPosts: number | null;
  maxPosts: number | null;
  minViews: number | null;
  maxViews: number | null;
  order: DiscourseSearchOrder;
  status: DiscourseSearchStatus;
  expertResponse: boolean;
};

export function isDiscourseSearchFilter(filter: SourceSearchFilter): filter is DiscourseSearchFilter {
  return filter.source === 'linuxdo';
}

export type NodeSeekSearchFilter = {
  source: 'nodeseek';
  category: string;
  sort: NodeSeekSearchSort;
};

type YaohuoSearchFilter = {
  source: 'yaohuo';
  category: string;
};

export type SourceSearchFilter = V2exSearchFilter | DiscourseSearchFilter | NodeSeekSearchFilter | YaohuoSearchFilter;
export type V2exRequestFilter = V2exSearchFilter & { createdSince?: number };
export type SearchRequestFilter = Exclude<SourceSearchFilter, V2exSearchFilter> | V2exRequestFilter;

export type SearchFilterState = {
  [Site in Source]: Extract<SourceSearchFilter, { source: Site }>;
};

export const DEFAULT_SEARCH_FILTERS: SearchFilterState = {
  v2ex: { source: 'v2ex', sort: 'time', timeRange: 'all', node: '', username: '', operator: 'or' },
  linuxdo: {
    source: 'linuxdo',
    scope: 'all',
    category: '',
    tags: [],
    tagMatch: 'any',
    username: '',
    visited: [],
    status: '',
    timeRange: 'all',
    dateRelation: 'after',
    date: '',
    minPosts: null,
    maxPosts: null,
    minViews: null,
    maxViews: null,
    order: 'latest',
    expertResponse: false
  },
  nodeseek: { source: 'nodeseek', category: '', sort: 'postTime' },
  yaohuo: { source: 'yaohuo', category: '0' }
};

export const searchTimeRangeItems: { value: SearchTimeRange; label: string }[] = [
  { value: 'all', label: '不限时间' },
  { value: 'day', label: '24小时' },
  { value: 'week', label: '7天' },
  { value: 'month', label: '30天' },
  { value: 'year', label: '1年' }
];

export const discourseSearchStatusItems: { value: DiscourseSearchStatus; label: string }[] = [
  { value: '', label: '不限状态' },
  { value: 'open', label: '开放' },
  { value: 'closed', label: '已关闭' },
  { value: 'public', label: '公开' },
  { value: 'archived', label: '已归档' },
  { value: 'noreplies', label: '无回复' },
  { value: 'single_user', label: '单一用户' },
  { value: 'solved', label: '已解决' },
  { value: 'unsolved', label: '未解决' }
];

export const discourseVisitedItems: { value: DiscourseVisitedFilter; label: string }[] = [
  { value: 'seen', label: '我读过' },
  { value: 'bookmarks', label: '我已添加为书签' },
  { value: 'likes', label: '我赞过' },
  { value: 'posted', label: '我发过帖' },
  { value: 'created', label: '我创建' }
];

const TIME_RANGE_DAYS: Partial<Record<SearchTimeRange, number>> = {
  day: 1,
  week: 7,
  month: 30,
  year: 365
};

function categoryForFilter(categories: Category[], source: Source, id: string) {
  const value = id.trim();
  return categories.find((category) => category.source === source && category.id === value);
}

export function defaultSearchFilterForSource<T extends Source>(source: T): SearchFilterState[T] {
  const filter = DEFAULT_SEARCH_FILTERS[source];
  return (
    isDiscourseSearchFilter(filter)
      ? { ...filter, tags: [...filter.tags], visited: [...filter.visited] }
      : { ...filter }
  ) as SearchFilterState[T];
}

function searchTimeRangeLabel(value: SearchTimeRange) {
  return searchTimeRangeItems.find((item) => item.value === value)?.label || '不限时间';
}

function searchTimeRangeStartDate(value: SearchTimeRange, nowMs = Date.now()) {
  const days = TIME_RANGE_DAYS[value];
  if (!days) {
    return '';
  }
  const date = new Date(nowMs - days * 24 * 60 * 60 * 1000);
  return date.toISOString().slice(0, 10);
}

export function searchTimeRangeStartEpoch(value: SearchTimeRange, nowMs = Date.now()) {
  const days = TIME_RANGE_DAYS[value];
  return days ? Math.floor((nowMs - days * 24 * 60 * 60 * 1000) / 1000) : undefined;
}

function categoryLabel(categories: Category[], source: Source, id: string) {
  return categoryForFilter(categories, source, id)?.name || id.trim();
}

function cleanDiscourseTags(tags: string[]) {
  return [...new Set(tags.map((tag) => tag.trim().replace(/^#+/, '')).filter(Boolean))];
}

function validSearchDate(value: string) {
  const clean = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    return false;
  }
  const date = new Date(`${clean}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === clean;
}

// The draft keeps its relative range. A submitted request and its cache key share
// the exact date (Discourse) or epoch second (SOV2EX) across every page and retry.
export function snapshotSearchFilter(filter: SourceSearchFilter): SearchRequestFilter {
  if (filter.source === 'linuxdo') {
    const snapshot = { ...filter, tags: [...filter.tags], visited: [...filter.visited] };
    if (filter.timeRange !== 'all' && !validSearchDate(filter.date)) {
      snapshot.date = searchTimeRangeStartDate(filter.timeRange);
      snapshot.dateRelation = 'after';
      snapshot.timeRange = 'all';
    }
    return snapshot;
  }
  if (filter.source === 'v2ex' && filter.timeRange !== 'all') {
    return { ...filter, createdSince: searchTimeRangeStartEpoch(filter.timeRange) };
  }
  return { ...filter };
}

function validRangeValue(value: number | null) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

export const discourseSearchRanges = [
  { kind: 'posts', name: '帖子数', summary: '帖子', fields: ['minPosts', 'maxPosts'] },
  { kind: 'views', name: '浏览量', summary: '浏览', fields: ['minViews', 'maxViews'] }
] as const;

const discourseRangeFields = discourseSearchRanges.flatMap(({ fields }) => fields);

export type DiscourseSearchFilterError = Readonly<{
  field: 'date' | (typeof discourseRangeFields)[number];
  message: string;
}>;

export function discourseSearchFilterError(filter: DiscourseSearchFilter): DiscourseSearchFilterError | null {
  if (filter.date.trim() && !validSearchDate(filter.date)) {
    return { field: 'date', message: '请选择有效日期' };
  }
  const invalidField = discourseRangeFields.find((field) => {
    const value = filter[field];
    return value !== null && validRangeValue(value) === null;
  });
  if (invalidField) {
    return { field: invalidField, message: '帖子数和浏览量必须是非负整数' };
  }
  for (const {
    name,
    fields: [min, max]
  } of discourseSearchRanges) {
    const lower = filter[min];
    const upper = filter[max];
    if (lower !== null && upper !== null && lower > upper) {
      return { field: max, message: `${name}最小值不能大于最大值` };
    }
  }
  return null;
}

export function buildDiscourseSearchQuery(query: string, filter: DiscourseSearchFilter) {
  const parts = [query.trim()];
  if (filter.scope === 'title') {
    parts.push('in:title');
  }
  const category = filter.category.trim();
  if (category) {
    parts.push(`category:${category}`);
  }
  const tags = cleanDiscourseTags(filter.tags);
  if (tags.length) {
    parts.push(`tags:${tags.join(filter.tagMatch === 'all' ? '+' : ',')}`);
  }
  for (const visited of filter.visited) {
    parts.push(`in:${visited}`);
  }
  if (filter.status) {
    parts.push(`status:${filter.status}`);
  }
  const username = filter.username.trim().replace(/^@+/, '');
  if (username) {
    parts.push(`@${username}`);
  }
  const date = filter.date.trim();
  if (validSearchDate(date)) {
    parts.push(`${filter.dateRelation}:${date}`);
  } else {
    const after = searchTimeRangeStartDate(filter.timeRange);
    if (after) {
      parts.push(`after:${after}`);
    }
  }
  const ranges = [
    ['min_posts', validRangeValue(filter.minPosts)],
    ['max_posts', validRangeValue(filter.maxPosts)],
    ['min_views', validRangeValue(filter.minViews)],
    ['max_views', validRangeValue(filter.maxViews)]
  ] as const;
  for (const [name, value] of ranges) {
    if (value !== null) {
      parts.push(`${name}:${value}`);
    }
  }
  if (filter.expertResponse) {
    parts.push('with:category_expert_response');
  }
  if (filter.order === 'latest') {
    parts.push('order:latest');
  }
  return parts.filter(Boolean).join(' ');
}

export function searchFilterSummary(
  source: Source,
  filter: SourceSearchFilter,
  categories: Category[],
  authorDisplayName?: string
) {
  const parts: string[] = [];
  if (source === 'v2ex' && filter.source === 'v2ex') {
    if (filter.sort === 'relevance') {
      parts.push('相关');
    }
    if (filter.node.trim()) {
      parts.push(categoryLabel(categories, 'v2ex', filter.node));
    }
    if (filter.username.trim()) {
      parts.push(filter.username.trim().replace(/^@+/, ''));
    }
    if (filter.operator === 'and') {
      parts.push('全部关键词');
    }
    if (filter.timeRange !== 'all') {
      parts.push(searchTimeRangeLabel(filter.timeRange));
    }
  }
  if (isDiscourseSearchFilter(filter) && filter.source === source) {
    if (filter.scope === 'title') {
      parts.push('标题');
    }
    if (filter.category.trim()) {
      parts.push(categoryLabel(categories, source, filter.category));
    }
    const tags = cleanDiscourseTags(filter.tags);
    if (tags.length) {
      parts.push(tags.join(filter.tagMatch === 'all' ? ' + ' : '、'));
    }
    parts.push(
      ...discourseVisitedItems.filter((item) => filter.visited.includes(item.value)).map((item) => item.label)
    );
    const statusLabel = discourseSearchStatusItems.find((item) => item.value && item.value === filter.status)?.label;
    if (statusLabel) parts.push(statusLabel);
    if (filter.username.trim()) {
      parts.push(authorDisplayName || filter.username.trim().replace(/^@+/, ''));
    }
    if (validSearchDate(filter.date)) {
      parts.push(`${filter.date}${filter.dateRelation === 'before' ? '前' : '后'}`);
    } else if (filter.timeRange !== 'all') {
      parts.push(searchTimeRangeLabel(filter.timeRange));
    }
    for (const {
      summary,
      fields: [min, max]
    } of discourseSearchRanges) {
      const lower = validRangeValue(filter[min]);
      const upper = validRangeValue(filter[max]);
      if (lower !== null || upper !== null) parts.push(`${summary} ${lower ?? 0}–${upper ?? '∞'}`);
    }
    if (filter.expertResponse) {
      parts.push('专家回应');
    }
    if (filter.order === 'relevance') {
      parts.push('相关');
    }
  }
  if (source === 'nodeseek' && filter.source === 'nodeseek') {
    if (filter.category.trim()) {
      parts.push(categoryLabel(categories, 'nodeseek', filter.category));
    }
    if (filter.sort === 'replyTime') {
      parts.push('新评论');
    }
  }
  if (source === 'yaohuo' && filter.source === 'yaohuo' && filter.category.trim() && filter.category !== '0') {
    parts.push(categoryLabel(categories, 'yaohuo', filter.category));
  }
  return parts.join(' · ');
}

function titleSearchTerms(query: string) {
  const tokens = query.match(/(?:[^\s"]|"[^"]*")+/g) || [];
  return tokens
    .filter((term) => !/^[-@#]|^[a-z_]+:/i.test(term))
    .map((term) => term.replace(/^"|"$/g, '').toLowerCase());
}

export function parseSearchExpression(query: string, discourse?: DiscourseSearchFilter) {
  const exclude: string[] = [];
  let adapterQuery = query;
  if (query.includes('-')) {
    const include: string[] = [];
    for (const part of query.trim().split(/\s+/)) {
      if (part.startsWith('-') && part.length > 1) exclude.push(part.slice(1).toLowerCase());
      else include.push(part);
    }
    if (exclude.length) adapterQuery = include.join(' ');
  }
  if (discourse && adapterQuery) adapterQuery = buildDiscourseSearchQuery(adapterQuery, discourse);
  return { query, adapterQuery, exclude };
}

type SearchExpression = ReturnType<typeof parseSearchExpression>;

/** An explicit exclusion supersedes an older match. A missing or malformed hit does not. */
export type FilteredSearchResponse = SearchResponse & { excludedIds?: string[] };

export function filterSearchResponseItems(
  items: SearchTopic[],
  filter: SourceSearchFilter | undefined,
  { query, exclude }: SearchExpression
) {
  const titleTerms = filter?.source === 'linuxdo' && filter.scope === 'title' ? titleSearchTerms(query) : [];
  const category = filter?.source === 'nodeseek' || filter?.source === 'yaohuo' ? filter.category : '';
  const matchCategory = category.trim() && category !== '0';
  let missingTitleCount = 0;
  const excludedIds: string[] = [];
  const matches = items.filter((item) => {
    if (!item.title.trim()) {
      missingTitleCount++;
      return false;
    }
    if (matchCategory && item.categoryId !== category && item.category !== category) return false;
    if (titleTerms.length) {
      const title = item.title.toLowerCase();
      if (!titleTerms.every((term) => title.includes(term))) return false;
    }
    if (!exclude.length) return true;
    const account = item.source === 'linuxdo' ? item.authorId || '' : '';
    const text =
      `${item.title} ${item.excerpt || ''} ${item.author || ''} ${item.category || ''} ${account}`.toLowerCase();
    if (!exclude.some((term) => text.includes(term))) return true;
    excludedIds.push(item.id);
    return false;
  });
  if (missingTitleCount && missingTitleCount === items.length) {
    throw Object.assign(new Error('搜索结果缺少标题'), { reason: 'parse_empty' });
  }
  return { items: matches, missingTitleCount, excludedIds };
}
