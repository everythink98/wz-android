import { defaultSourceOrder, isNotificationSource, isSessionSource, type Source } from '@/domain/forum/sourceCatalog';
import { isRecord } from '@/domain/shared/record';

export interface ContentSourcePreference {
  source: Source;
  enabled: boolean;
}
export interface CommittedContentSources {
  enabled: readonly Source[];
  disableCounts: Partial<Record<Source, number>>;
}
export type ContentSourceEdit =
  | { kind: 'set-source-enabled'; source: Source; enabled: boolean }
  | { kind: 'move-source'; source: Source; offset: -1 | 1 }
  | { kind: 'drop-source'; source: Source; target: Source; fromOrder: readonly Source[] };

export function applyContentSourceEdit(list: ContentSourcePreference[], edit: ContentSourceEdit) {
  const index = list.findIndex((item) => item.source === edit.source);
  const item = list[index];
  if (!item) return list;
  if (edit.kind === 'set-source-enabled') {
    if (item.enabled === edit.enabled) return list;
    return list.map((entry) => (entry === item ? { source: edit.source, enabled: edit.enabled } : entry));
  }
  if (
    edit.kind === 'drop-source' &&
    (edit.fromOrder.length !== list.length || list.some(({ source }, i) => edit.fromOrder[i] !== source))
  )
    return list;
  const to =
    edit.kind === 'drop-source' ? list.findIndex((entry) => entry.source === edit.target) : index + edit.offset;
  if (to === index || !list[to]) return list;
  const next = list.slice();
  next.splice(index, 1);
  next.splice(to, 0, item);
  return next;
}

export function normalizeContentSourcePreferences(value: unknown, enableMissingSources: boolean | 'omit' = true) {
  const missing = new Set(defaultSourceOrder);
  const preferences: ContentSourcePreference[] = [];
  if (Array.isArray(value))
    for (const entry of value) {
      if (!isRecord(entry) || typeof entry.enabled !== 'boolean') continue;
      const source = entry.source as Source;
      if (missing.delete(source)) preferences.push({ source, enabled: entry.enabled });
    }
  if (enableMissingSources !== 'omit')
    for (const source of missing) preferences.push({ source, enabled: enableMissingSources });
  return preferences;
}
export function defaultContentSourcePreferences() {
  return normalizeContentSourcePreferences([]);
}

export function projectContentSourcePreferences(value: unknown, missing: true | 'omit' = true) {
  const prefs = normalizeContentSourcePreferences(value, missing);
  const enabledSources = prefs.filter((item) => item.enabled).map((item) => item.source);
  return {
    orderedSources: prefs.map((item) => item.source),
    enabledSources,
    sessionSources: enabledSources.filter(isSessionSource),
    notificationSources: enabledSources.filter(isNotificationSource)
  };
}

export function commitContentSources(
  preferences: readonly ContentSourcePreference[],
  previous?: CommittedContentSources
): CommittedContentSources {
  const enabled = normalizeContentSourcePreferences(preferences, false)
    .filter((item) => item.enabled)
    .map((item) => item.source);
  const before = previous?.enabled ?? defaultSourceOrder;
  const disabled = before.filter((source) => !enabled.includes(source));
  if (previous && !disabled.length && enabled.length === before.length) return previous;
  const disableCounts = { ...previous?.disableCounts };
  for (const source of disabled) disableCounts[source] = (disableCounts[source] ?? 0) + 1;
  return { enabled, disableCounts };
}

export function projectReaderSources(
  visible: readonly ContentSourcePreference[],
  committed: CommittedContentSources | undefined
) {
  const view = committed && projectContentSourcePreferences(visible, 'omit');
  return {
    orderedSources: view?.orderedSources ?? [],
    visibleContentSources: view?.enabledSources ?? [],
    visibleSessionSources: view?.sessionSources ?? [],
    visibleNotificationSources: view?.notificationSources ?? [],
    hasCommittedSourceSettings: !!committed,
    persistedNotificationAccess: {
      enabled: committed?.enabled.filter(isNotificationSource) ?? [],
      disableCounts: committed?.disableCounts ?? {}
    }
  };
}
