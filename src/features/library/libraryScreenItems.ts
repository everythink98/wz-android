import { topicKey } from '@/domain/forum/entityKeys';
import type { FollowedUserRow, TopicRecord } from '@/domain/reader/readerData';
import { groupLibraryRecordsByTime, libraryTimeGroups } from './model/libraryFilters';

export type LibraryListItem =
  | { type: 'section'; key: string; label: string; first: boolean }
  | { type: 'record'; key: string; record: TopicRecord; first: boolean };
export type LibraryDataItem = FollowedUserRow | LibraryListItem;
export interface LibraryPage {
  records: readonly (TopicRecord | FollowedUserRow)[];
}

export function libraryDataItemKey(item: LibraryDataItem) {
  return 'user' in item ? item.storageKey : item.key;
}
export function libraryDataItemType(item: LibraryDataItem) {
  return 'user' in item ? 'user' : item.type;
}

export function createLibraryListItems(records: TopicRecord[], now = new Date()) {
  const items: LibraryListItem[] = [];
  for (const { label, records: group } of groupLibraryRecordsByTime(records, now)) {
    items.push({ type: 'section', key: 'section:' + label, first: !items.length, label });
    group.forEach((record, index) =>
      items.push({ type: 'record', record, key: topicKey(record.topic), first: index === 0 })
    );
  }
  return items;
}

export function createLibraryPageProjection() {
  const cache = new WeakMap<LibraryPage, { day: number; items: LibraryListItem[] }>();
  return (pages: readonly LibraryPage[], localDay: number) => {
    const groups = new Map<string, LibraryListItem[]>();
    for (const page of pages) {
      let saved = cache.get(page);
      if (saved?.day !== localDay) {
        saved = {
          day: localDay,
          items: createLibraryListItems(
            page.records.filter((entry): entry is TopicRecord => 'topic' in entry),
            new Date(localDay)
          )
        };
        cache.set(page, saved);
      }
      let group: LibraryListItem[] = [];
      for (const item of saved.items) {
        if (item.type === 'section') {
          group = groups.get(item.label) ?? [];
          groups.set(item.label, group);
          if (group.length) continue;
        }
        group.push(item.type === 'record' && item.first && group.length > 1 ? { ...item, first: false } : item);
      }
    }
    return libraryTimeGroups.flatMap((label) => groups.get(label) ?? []);
  };
}
