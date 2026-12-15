import type { Source, Topic, UserDetails, UserTopicsPage } from '@/domain/forum/models';
import { createEmptyReaderData, sanitizeReaderSettings, topicKey, userKey, type ReaderSettings } from './readerData';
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
  | { type: 'follow'; user: UserDetails & Partial<UserTopicsPage>; enabled: boolean; at: string }
  | { type: 'delete'; collection: ReaderCollection; keys: readonly string[]; at: string }
  | { type: 'clear-history'; at: string }
  | { type: 'settings'; patch: ReaderSettingsUpdate };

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

export function readerCommandChange(current: ReaderState, command: ReaderCommand) {
  const change: ReaderDelta = { membership: [], counts: {} };
  if (readerCommandTargetsPrivateTopic(command)) return change;
  const set = (collection: ReaderCollection, key: string, present: boolean) => {
    if (Object.hasOwn(current[collection], key) === present) return;
    change.membership.push({ collection, key, present });
    change.counts[collection] = (change.counts[collection] ?? current.counts[collection]) + (present ? 1 : -1);
  };
  switch (command.type) {
    case 'visit':
      set('history', topicKey(command.topic), true);
      break;
    case 'favorite':
      set('favorites', topicKey(command.topic), command.enabled);
      break;
    case 'follow':
      set('followedUsers', userKey(command.user), command.enabled);
      break;
    case 'delete':
      for (const key of new Set(command.keys)) set(command.collection, key, false);
      break;
    case 'clear-history':
      for (const key of Object.keys(current.history)) set('history', key, false);
      break;
    case 'settings':
      change.settings = applyReaderSettings(current.settings, command.patch);
      break;
  }
  return change;
}

export function projectReaderCommand(current: ReaderState, command: ReaderCommand, published = current): ReaderState {
  return applyToProjection(published, current, readerCommandChange(current, command));
}
