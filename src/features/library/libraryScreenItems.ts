import { type FollowedUserRecord, type TopicRecord, userKey } from '@/domain/reader/readerData';
import { groupLibraryRecordsByTime } from './model/libraryFilters';

export type LibraryListItem =
  | { type: 'section'; key: string; label: string; first: boolean }
  | { type: 'record'; key: string; record: TopicRecord; first: boolean };

export type LibraryDataItem = FollowedUserRecord | LibraryListItem;

function libraryRecordKey(record: TopicRecord) {
  return `${record.topic.source}:${record.topic.id}`;
}

export function createLibraryListItems(records: TopicRecord[], now = new Date()): LibraryListItem[] {
  const items: LibraryListItem[] = [];
  for (const section of groupLibraryRecordsByTime(records, now)) {
    items.push({ type: 'section', key: `section:${section.label}`, label: section.label, first: items.length === 0 });
    for (const record of section.records) {
      items.push({ type: 'record', key: libraryRecordKey(record), record, first: items.length === 1 });
    }
  }
  return items;
}

export function libraryDataItemKey(item: LibraryDataItem) {
  return 'user' in item ? userKey(item.user) : item.key;
}

export function libraryDataItemType(item: LibraryDataItem) {
  return 'user' in item ? 'user' : item.type;
}
