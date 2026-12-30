import type { FeedSource } from '@/domain/forum/models';
import { sourceCatalog, type Source } from '@/domain/forum/sourceCatalog';
import type { TopicRecord } from '@/domain/reader/readerData';
import {
  readerCategoryFilterValue,
  parseReaderCategoryFilter,
  type ReaderCategory
} from '@/domain/reader/readerRecordState';

interface LibraryFilters {
  source: FeedSource;
  category: string;
  legacyCategoryKey?: string;
}
export const allLibraryFilters: LibraryFilters = { source: 'all', category: 'all' };

export function scopeLibraryFilters(selection: LibraryFilters, enabledSources: readonly Source[]): LibraryFilters {
  const { source, category } = selection;
  if (source !== 'all' && !enabledSources.includes(source)) return allLibraryFilters;
  const { key } = parseReaderCategoryFilter(category);
  if (
    category !== 'all' &&
    !enabledSources.some((site) => key.startsWith(site + ':') && (source === 'all' || source === site))
  )
    return { source, category: 'all' };
  return selection;
}

interface LibraryCategoryItem {
  value: string;
  label: string;
  legacyCategoryKey?: string;
}

export function libraryCategoryFilterItems(categories: ReaderCategory[], source: FeedSource): LibraryCategoryItem[] {
  const options = categories.filter((item) => source === 'all' || item.source === source);
  const names = new Map<string, Set<Source>>();
  const localCounts = new Map<string, number>();
  for (const item of options) {
    const sites = names.get(item.name) ?? new Set<Source>();
    names.set(item.name, sites.add(item.source));
    const local = item.source + ':' + item.name;
    localCounts.set(local, (localCounts.get(local) ?? 0) + 1);
  }
  const items: LibraryCategoryItem[] = [{ value: 'all', label: '全部' }];
  for (const item of options) {
    const parts = [];
    if (names.get(item.name)!.size > 1) parts.push(sourceCatalog[item.source].label);
    if (localCounts.get(item.source + ':' + item.name)! > 1)
      parts.push(item.match === 'name' ? '仅名称' : 'ID ' + item.id);
    parts.push(item.name);
    items.push({
      value: readerCategoryFilterValue(item),
      label: parts.join(' · '),
      legacyCategoryKey: item.legacyCategoryKey
    });
  }
  return items;
}

export function resolveLibraryFilters(
  selection: LibraryFilters,
  enabledSources: readonly Source[],
  categories: ReaderCategory[],
  categoriesReady: boolean
) {
  const scoped = scopeLibraryFilters(selection, enabledSources);
  const categoryItems = libraryCategoryFilterItems(
    categories.filter((item) => enabledSources.includes(item.source)),
    scoped.source
  );
  const item = categoryItems.find((item) => item.value === scoped.category);
  return {
    source: scoped.source,
    category: categoriesReady ? (item?.value ?? 'all') : scoped.category,
    legacyCategoryKey: categoriesReady ? item?.legacyCategoryKey : scoped.legacyCategoryKey,
    categoryItems
  };
}

export const libraryTimeGroups = ['今天', '近 7 天', '更早'] as const;

export function groupLibraryRecordsByTime(records: readonly TopicRecord[], now = new Date()) {
  const date = new Date(now);
  const today = date.setHours(0, 0, 0, 0);
  const week = date.setDate(date.getDate() - 6);
  const groups = libraryTimeGroups.map((label) => ({ label, records: [] as TopicRecord[] }));
  for (const record of records) {
    const time = Date.parse(record.savedAt);
    groups[time >= today ? 0 : time >= week ? 1 : 2]!.records.push(record);
  }
  return groups.filter((group) => group.records.length > 0);
}
