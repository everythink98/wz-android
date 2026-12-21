import type { Source, Topic, UserDetails } from '@/domain/forum/models';
import {
  createEmptyReaderData,
  historyRetentionLimit,
  sanitizeReaderSettings,
  topicKey,
  userKey,
  type ReaderSettings
} from './readerData';
import { applyContentSourceEdit, type ContentSourceEdit } from './contentSourcePreferences';

export type ReaderStatus = 'loading' | 'ready' | 'recovery' | 'restart-required';
export const readerStorageRestartMessage = '本机资料事务状态不明，请重新启动后恢复。';

export const readerCollections = ['favorites', 'history', 'followedUsers'] as const;
export type ReaderCollection = (typeof readerCollections)[number];
type ReaderKeys = Readonly<Record<string, unknown>>;

export interface ReaderMembership {
  favorites: ReaderKeys;
  history: ReaderKeys;
  followedUsers: ReaderKeys;
}

export interface ReaderView extends ReaderMembership {
  settings: ReaderSettings;
}

export interface ReaderState extends ReaderView {
  counts: Record<ReaderCollection, number>;
}

export type ReaderSettingsUpdate = Partial<ReaderSettings> | ContentSourceEdit;

export function applyReaderSettings(current: ReaderSettings, patch: ReaderSettingsUpdate): ReaderSettings {
  if (!('kind' in patch)) return sanitizeReaderSettings({ ...current, ...patch });
  const contentSources = applyContentSourceEdit(current.contentSources, patch);
  return contentSources === current.contentSources ? current : { ...current, contentSources };
}

export type ReaderCommand =
  | { type: 'visit'; topic: Topic; at: string }
  | { type: 'topic-summary'; topic: Topic }
  | { type: 'favorite'; topic: Topic; enabled: boolean; at: string }
  | { type: 'follow'; user: UserDetails & { topics?: Topic[] }; enabled: boolean; at: string }
  | { type: 'delete'; collection: ReaderCollection; keys: readonly string[]; at: string }
  | { type: 'clear-history'; confirmedHistory: ReaderKeys; at: string }
  | { type: 'settings'; patch: ReaderSettingsUpdate };

export const historyChangedMessage = '历史记录已变化，请重新确认后再清空';

// Optimistic visits may temporarily exceed the retention limit without changing the displayed count.
export function matchesConfirmedHistory(confirmed: ReaderKeys, keys: readonly string[]) {
  return keys.length === Object.keys(confirmed).length && keys.every((key) => Object.hasOwn(confirmed, key));
}

export function readerCommandTargetsPrivateTopic(command: ReaderCommand) {
  return 'topic' in command && command.topic.isPrivateMessage === true;
}

export interface ReaderChange {
  membership: { collection: ReaderCollection; key: string; present: boolean }[];
  counts: Partial<Record<ReaderCollection, number>>;
  changed: ReaderCollection[];
  settings?: ReaderSettings;
}

export interface ReaderPageRequest {
  collection: ReaderCollection;
  sources: readonly Source[];
  source: Source | 'all';
  category: string;
  after?: { time: number; ordinal: number };
}

export function createEmptyReaderState(): ReaderState {
  return {
    favorites: {},
    history: {},
    followedUsers: {},
    settings: createEmptyReaderData().settings,
    counts: { favorites: 0, history: 0, followedUsers: 0 }
  };
}

type ReaderDelta = Pick<ReaderChange, 'membership' | 'counts' | 'settings'>;

export function applyReaderChange(current: ReaderState, change: ReaderDelta) {
  return applyToProjection(current, current, change);
}

// A replay owns its intermediate states. Copy each changed collection once, before its first write.
export function projectReaderQueue(base: ReaderState, pending: readonly { command: ReaderCommand }[]) {
  return pending.reduce(
    (state, { command }) => applyToProjection(base, state, readerCommandChange(state, command)),
    base
  );
}

function applyToProjection(base: ReaderState, current: ReaderState, change: ReaderDelta): ReaderState {
  let next = current;
  for (const item of change.membership) {
    if (Object.hasOwn(next[item.collection], item.key) === item.present) continue;
    if (next[item.collection] === base[item.collection]) {
      const source = next[item.collection];
      const copy: Record<string, unknown> = Object.create(null);
      for (const key of Object.keys(source)) copy[key] = source[key];
      next = { ...next, [item.collection]: copy };
    }
    const keys = next[item.collection] as Record<string, unknown>;
    if (item.present) keys[item.key] = true;
    else delete keys[item.key];
  }
  if (change.settings && JSON.stringify(change.settings) !== JSON.stringify(current.settings)) {
    next = { ...next, settings: change.settings };
  }
  for (const collection of readerCollections) {
    const count = change.counts[collection];
    if (count !== undefined && count !== next.counts[collection]) {
      next = { ...next, counts: { ...next.counts, [collection]: count } };
    }
  }
  return next;
}

function readerCommandChange(current: ReaderState, command: ReaderCommand): ReaderDelta {
  const unchanged = { membership: [], counts: {} };
  if (readerCommandTargetsPrivateTopic(command)) return unchanged;
  function set(collection: ReaderCollection, keys: Iterable<string>, present: boolean): ReaderDelta {
    const membership: ReaderDelta['membership'] = [];
    for (const key of keys) {
      if (Object.hasOwn(current[collection], key) !== present) membership.push({ collection, key, present });
    }
    if (!membership.length) return unchanged;
    const before = current.counts[collection];
    const after = Math.max(0, before + (present ? membership.length : -membership.length));
    // Pending visits mark topics read immediately. Only the transaction knows which old row will be evicted.
    const count = collection === 'history' ? Math.min(after, historyRetentionLimit(before)) : after;
    return { membership, counts: { [collection]: count } };
  }
  switch (command.type) {
    case 'visit':
      return set('history', [topicKey(command.topic)], true);
    case 'favorite':
      return set('favorites', [topicKey(command.topic)], command.enabled);
    case 'follow':
      return set('followedUsers', [userKey(command.user)], command.enabled);
    case 'delete':
      return set(command.collection, new Set(command.keys), false);
    case 'clear-history': {
      const keys = Object.keys(current.history);
      if (current.history !== command.confirmedHistory && !matchesConfirmedHistory(command.confirmedHistory, keys))
        return unchanged;
      return set('history', keys, false);
    }
    case 'settings':
      return { ...unchanged, settings: applyReaderSettings(current.settings, command.patch) };
    case 'topic-summary':
      return unchanged;
  }
}

// A title or timestamp update can touch a row without changing its membership.
export function confirmsReaderProjection(base: ReaderState, command: ReaderCommand, receipt: ReaderChange) {
  const expected = readerCommandChange(base, command);
  let index = 0;
  for (const { collection, key, present } of receipt.membership) {
    if (Object.hasOwn(base[collection], key) === present) continue;
    const predicted = expected.membership[index++];
    if (predicted?.collection !== collection || predicted.key !== key || predicted.present !== present) return false;
  }
  if (index !== expected.membership.length) return false;
  for (const collection of readerCollections) {
    const before = base.counts[collection];
    if ((receipt.counts[collection] ?? before) !== (expected.counts[collection] ?? before)) return false;
  }
  const settings = receipt.settings ?? base.settings;
  const projected = expected.settings ?? base.settings;
  return settings === projected || JSON.stringify(settings) === JSON.stringify(projected);
}

export function projectReaderCommand(current: ReaderState, command: ReaderCommand): ReaderState {
  return applyReaderChange(current, readerCommandChange(current, command));
}
