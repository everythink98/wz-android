import {
  isNotificationSource,
  isSessionSource,
  sourceCatalog,
  sourceValues,
  type Source
} from '@/domain/forum/sourceCatalog';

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

export function applyContentSourceEdit(preferences: ContentSourcePreference[], edit: ContentSourceEdit) {
  const from = preferences.findIndex(({ source }) => source === edit.source);
  const moving = preferences[from];
  if (!moving) return preferences;
  if (edit.kind === 'set-source-enabled') {
    if (moving.enabled === edit.enabled) return preferences;
    return preferences.map((preference) =>
      preference.source === edit.source ? { ...preference, enabled: edit.enabled } : preference
    );
  }
  if (
    edit.kind === 'drop-source' &&
    (preferences.length !== edit.fromOrder.length ||
      preferences.some(({ source }, index) => source !== edit.fromOrder[index]))
  )
    return preferences;
  const to =
    edit.kind === 'move-source' ? from + edit.offset : preferences.findIndex(({ source }) => source === edit.target);
  if (!preferences[to] || to === from) return preferences;
  const next = [...preferences];
  next.splice(from, 1);
  next.splice(to, 0, moving);
  return next;
}

const initialDefaultSources: Source[] = ['v2ex', 'linuxdo', 'nodeseek', 'yaohuo'];
const defaultSources = [
  ...initialDefaultSources,
  ...sourceValues.filter((source) => !initialDefaultSources.includes(source))
];

export function defaultContentSourcePreferences(): ContentSourcePreference[] {
  return defaultSources.map((source) => ({ source, enabled: true }));
}

export function normalizeContentSourcePreferences(
  value: unknown,
  enableMissingSources = true
): ContentSourcePreference[] {
  const preferences = Array.isArray(value) ? value : [];
  const seen = new Set<Source>();
  const normalized: ContentSourcePreference[] = [];

  for (const preference of preferences) {
    if (!preference || typeof preference !== 'object' || Array.isArray(preference)) {
      continue;
    }
    const { enabled, source } = preference as Record<string, unknown>;
    if (
      typeof source !== 'string' ||
      !Object.prototype.hasOwnProperty.call(sourceCatalog, source) ||
      typeof enabled !== 'boolean'
    ) {
      continue;
    }
    const typedSource = source as Source;
    if (seen.has(typedSource)) {
      continue;
    }
    seen.add(typedSource);
    normalized.push({ source: typedSource, enabled });
  }

  for (const source of defaultSources) {
    if (!seen.has(source)) {
      normalized.push({ source, enabled: enableMissingSources });
    }
  }
  return normalized;
}

function selectSources(preferences: readonly ContentSourcePreference[]) {
  const orderedSources: Source[] = [];
  const enabledSources: Source[] = [];
  for (const { source, enabled } of preferences) {
    orderedSources.push(source);
    if (enabled) enabledSources.push(source);
  }
  return {
    orderedSources,
    enabledSources,
    sessionSources: enabledSources.filter(isSessionSource),
    notificationSources: enabledSources.filter(isNotificationSource)
  };
}

export function projectContentSourcePreferences(value: unknown, settled = true) {
  return selectSources(settled ? normalizeContentSourcePreferences(value) : []);
}

export function commitContentSources(
  preferences: readonly ContentSourcePreference[],
  previous?: CommittedContentSources
): CommittedContentSources {
  const enabled = preferences.filter((entry) => entry.enabled).map((entry) => entry.source);
  const revoked = (previous?.enabled ?? sourceValues).filter((source) => !enabled.includes(source));
  if (previous && !revoked.length && previous.enabled.length === enabled.length) return previous;
  // Two SQLite commits can share one render. A re-enable must not erase an earlier revocation.
  const disableCounts = { ...previous?.disableCounts };
  for (const source of revoked) disableCounts[source] = (disableCounts[source] ?? 0) + 1;
  return { enabled, disableCounts };
}

export function projectReaderSources(
  visible: readonly ContentSourcePreference[],
  committed: CommittedContentSources | undefined
) {
  // Recovery has default settings for rendering, but has yet to restore any source permissions.
  const selection = selectSources(committed ? visible : []);
  return {
    orderedSources: selection.orderedSources,
    visibleContentSources: selection.enabledSources,
    visibleSessionSources: selection.sessionSources,
    visibleNotificationSources: selection.notificationSources,
    hasCommittedSourceSettings: committed !== undefined,
    persistedNotificationAccess: {
      enabled: committed?.enabled.filter(isNotificationSource) ?? [],
      disableCounts: committed?.disableCounts ?? {}
    }
  };
}
