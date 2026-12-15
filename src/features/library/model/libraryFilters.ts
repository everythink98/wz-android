import type { Category, FeedSource } from '@/domain/forum/models';
import { sourceCatalog, type Source } from '@/domain/forum/sourceCatalog';
import type { TopicRecord } from '@/domain/reader/readerData';

interface LibrarySection {
  label: string;
  records: TopicRecord[];
}

interface LibraryFilters {
  source: FeedSource;
  category: string;
}

export const allLibraryFilters: LibraryFilters = { source: 'all', category: 'all' };

export function scopeLibraryFilters(selection: LibraryFilters, enabledSources: readonly Source[]) {
  return selection.source === 'all' || enabledSources.includes(selection.source) ? selection : allLibraryFilters;
}

export function resolveLibraryFilters(
  selection: LibraryFilters,
  enabledSources: readonly Source[],
  categories: Category[],
  categoriesReady: boolean
) {
  const { source, category: requestedCategory } = scopeLibraryFilters(selection, enabledSources);
  const categoryItems = libraryCategoryFilterItems(
    categories.filter((item) => enabledSources.includes(item.source)),
    source
  );
  const category =
    !categoriesReady || categoryItems.some((item) => item.value === requestedCategory) ? requestedCategory : 'all';
  return { source, category, categoryItems };
}

function libraryCategoryLabel(category: Category) {
  if (category.source === 'linuxdo' && category.id === 'uncategorized') {
    return '未分类';
  }
  return category.name || category.id;
}

export function libraryCategoryFilterItems(categories: Category[], source: FeedSource) {
  const options = new Map<string, { source: Source; label: string }>();
  const labelSources = new Map<string, Source | 'shared'>();
  for (const category of categories) {
    if (source !== 'all' && category.source !== source) continue;
    const value = `${category.source}:${category.id}`;
    if (options.has(value)) continue;
    const label = libraryCategoryLabel(category);
    options.set(value, { source: category.source, label });
    const previousSource = labelSources.get(label);
    labelSources.set(label, previousSource && previousSource !== category.source ? 'shared' : category.source);
  }
  return [
    { value: 'all', label: '全部' },
    ...Array.from(options, ([value, option]) => ({
      value,
      label:
        labelSources.get(option.label) === 'shared'
          ? `${sourceCatalog[option.source].label} · ${option.label}`
          : option.label
    }))
  ];
}

const savedTimes = new WeakMap<TopicRecord, { savedAt: string; time: number }>();

export function groupLibraryRecordsByTime(records: TopicRecord[], now = new Date()): LibrarySection[] {
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const weekStart = new Date(todayStart);
  weekStart.setDate(weekStart.getDate() - 6);
  const todayTime = todayStart.getTime();
  const weekTime = weekStart.getTime();
  const groups: LibrarySection[] = [
    { label: '今天', records: [] },
    { label: '近 7 天', records: [] },
    { label: '更早', records: [] }
  ];
  for (const record of records) {
    let cached = savedTimes.get(record);
    if (cached?.savedAt !== record.savedAt) {
      cached = { savedAt: record.savedAt, time: Date.parse(record.savedAt) };
      savedTimes.set(record, cached);
    }
    const { time } = cached;
    if (time >= todayTime) groups[0].records.push(record);
    else if (time >= weekTime) groups[1].records.push(record);
    else groups[2].records.push(record);
  }
  return groups.filter((group) => group.records.length > 0);
}
