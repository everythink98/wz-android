import type { Category, Source, Topic, UserDetails } from '@/domain/forum/models';
import { categoryKey, topicKey } from '@/domain/forum/entityKeys';
import {
  createEmptyReaderData,
  followMemberKeys,
  followProfile,
  numberedFollowName,
  historyRetentionLimit,
  readerCollections,
  sanitizeReaderSettings,
  type FollowedUserRow,
  type ReaderCollection,
  type ReaderSettings
} from './readerData';
import { applyContentSourceEdit, type ContentSourceEdit } from './contentSourcePreferences';

export const historyChangedMessage = '历史记录已变化，请重新确认后再清空';
export const readerStorageRestartMessage = '本机资料事务状态不明，请重新启动后恢复。';

export type ReaderStatus = 'loading' | 'ready' | 'recovery' | 'restart-required';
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
export type ReaderCommand =
  | {
      type: 'visit';
      topic: Topic;
      at: string;
    }
  | {
      type: 'topic-summary';
      topic: Topic;
    }
  | {
      type: 'favorite';
      topic: Topic;
      enabled: boolean;
      at: string;
    }
  | {
      type: 'follow';
      user: UserDetails;
      enabled: boolean;
      at: string;
    }
  | {
      type: 'unfollow';
      record: FollowedUserRow;
      at: string;
    }
  | {
      type: 'delete';
      collection: 'favorites' | 'history';
      keys: readonly string[];
      at: string;
    }
  | {
      type: 'clear-history';
      confirmedHistory: ReaderKeys;
      at: string;
    }
  | {
      type: 'settings';
      patch: ReaderSettingsUpdate;
    };
export interface ReaderChange {
  membership: {
    collection: ReaderCollection;
    key: string;
    present: boolean;
    followName?: string;
  }[];
  counts: Partial<Record<ReaderCollection, number>>;
  changed: ReaderCollection[];
  settings?: ReaderSettings;
}
export interface ReaderCategory extends Category {
  legacyCategoryKey?: string;
  match?: 'id' | 'name';
}
export interface ReaderPageRequest {
  collection: ReaderCollection;
  sources: readonly Source[];
  source: Source | 'all';
  category: string;
  legacyCategoryKey?: string;
  after?: {
    time: number;
    ordinal: number;
  };
}
type ReaderDelta = Pick<ReaderChange, 'membership' | 'counts' | 'settings'>;

export function createEmptyReaderState(): ReaderState {
  const { settings, history, favorites, followedUsers } = createEmptyReaderData();
  return { settings, history, favorites, followedUsers, counts: { favorites: 0, history: 0, followedUsers: 0 } };
}
export function readerCategoryFilterValue(category: ReaderCategory) {
  const key = categoryKey(category);
  return category.match ? category.match + ':' + key : key;
}
export function parseReaderCategoryFilter(value: string) {
  const match = value.startsWith('name:') ? 'name' : value.startsWith('id:') ? 'id' : undefined;
  return { match, key: match ? value.slice(match.length + 1) : value };
}

export function matchesConfirmedHistory(confirmed: ReaderKeys, current: ReaderKeys | readonly string[]) {
  if (current === confirmed) return true;
  const keys = Array.isArray(current) ? current : Object.keys(current);
  return Object.keys(confirmed).length === keys.length && keys.every((key) => Object.hasOwn(confirmed, key));
}

export function readerCommandTargetsPrivateTopic(command: ReaderCommand) {
  return 'topic' in command && !!(command.topic.isPrivateMessage || command.topic.privateMessageScope);
}

export function applyReaderSettings(current: ReaderSettings, patch: ReaderSettingsUpdate) {
  if ('kind' in patch) {
    const contentSources = applyContentSourceEdit(current.contentSources, patch);
    return current.contentSources === contentSources ? current : { ...current, contentSources };
  }
  const settings = sanitizeReaderSettings({ ...current, ...patch });
  if (JSON.stringify(settings.contentSources) === JSON.stringify(current.contentSources))
    settings.contentSources = current.contentSources;
  return (Object.keys(settings) as (keyof ReaderSettings)[]).every((key) => settings[key] === current[key])
    ? current
    : settings;
}

export function applyReaderChange(
  current: ReaderState,
  { membership, counts, settings = current.settings }: ReaderDelta
): ReaderState {
  const edits: Partial<Record<ReaderCollection, Record<string, unknown>>> = {};
  const total = { ...current.counts };
  for (const { collection, key, present, followName } of membership) {
    const existing = edits[collection] ?? current[collection];
    const had = Object.hasOwn(existing, key);
    if (had === present && (collection !== 'followedUsers' || !present || existing[key] === (followName ?? true)))
      continue;
    const index = (edits[collection] ??= { ...current[collection] });
    if (present) index[key] = followName ?? true;
    else delete index[key];
    if (had !== present) total[collection] += present ? 1 : -1;
  }
  total.history = Math.min(total.history, historyRetentionLimit(current.counts.history));
  Object.assign(total, counts);
  if (
    settings === current.settings &&
    readerCollections.every((group) => !edits[group] && current.counts[group] === total[group])
  )
    return current;
  return { ...current, ...edits, settings, counts: total };
}

export function projectReaderCommand(current: ReaderState, command: ReaderCommand): ReaderState {
  if (readerCommandTargetsPrivateTopic(command)) return current;
  function set(collection: ReaderCollection, keys: readonly string[], present: boolean) {
    return applyReaderChange(current, { membership: keys.map((key) => ({ collection, key, present })), counts: {} });
  }
  switch (command.type) {
    case 'settings':
      return applyReaderChange(current, {
        membership: [],
        counts: {},
        settings: applyReaderSettings(current.settings, command.patch)
      });
    case 'follow':
    case 'unfollow': {
      const user = command.type === 'follow' ? command.user : command.record.user;
      const keys = followMemberKeys(current.followedUsers, user);
      const present = command.type === 'follow' && command.enabled;
      if (!keys || keys.some((key) => current.followedUsers[key]) === present) return current;
      if (!present) return set('followedUsers', keys, false);
      const followName = numberedFollowName(followProfile(user));
      return applyReaderChange(current, {
        membership: [{ collection: 'followedUsers', key: keys[0]!, present, followName }],
        counts: {}
      });
    }
    case 'favorite':
      return set('favorites', [topicKey(command.topic)], command.enabled);
    case 'visit':
      return set('history', [topicKey(command.topic)], true);
    case 'delete':
      return set(command.collection, command.keys, false);
    case 'topic-summary':
      return current;
    case 'clear-history':
      if (!matchesConfirmedHistory(command.confirmedHistory, current.history)) return current;
      return { ...current, history: {}, counts: { ...current.counts, history: 0 } };
  }
}
