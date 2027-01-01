import AsyncStorage from '@react-native-async-storage/async-storage';
import { z } from 'zod';
import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import {
  NOTIFICATION_DELIVERY_ROW_LIMIT,
  NOTIFICATION_RECEIPT_LIMIT as MAX_DELIVERED_IDS
} from '@/domain/notifications/notificationQuality';
import {
  addChatWork,
  chatDeliveryStateSchema,
  decideChatDelivery,
  isChatReceipt,
  planChatDelivery,
  type ChatDeliveryScan,
  type ChatDeliveryState
} from '@/domain/notifications/chatDelivery';
import { recordDiagnosticError } from '@/platform/diagnostics/diagnostics';

export const NOTIFICATION_STORAGE_KEY = 'wz.notifications.v1';
const firstOptInSources = new Set<NotificationSource>(['nodeseek', 'linuxdo', 'yaohuo']);

// Never persist an exception, site response or foreground timestamp as a background result.
const backgroundCheck = z.object({
  at: z.iso.datetime(),
  outcome: z.enum([
    'success',
    'chat-incomplete',
    'verification',
    'login',
    'denied',
    'network',
    'timeout',
    'response',
    'storage',
    'unknown'
  ]),
  lastSuccessAt: z.iso.datetime().optional()
});
export type NotificationBackgroundCheck = z.infer<typeof backgroundCheck>;
export type NotificationBackgroundFailure = Exclude<
  NotificationBackgroundCheck['outcome'],
  'success' | 'chat-incomplete'
>;

interface NotificationSourceState {
  intentEnabled: boolean;
  identityKey?: string;
  identityGeneration?: number;
  deliveryGeneration?: number;
  baselineReady: boolean;
  chat?: ChatDeliveryState;
  deliveredIds: string[];
  nodeSeekDeliveryVersion?: 2;
  nodeSeekEmptyAt?: string;
  lastSuccessAt?: string;
  backgroundCheck?: NotificationBackgroundCheck;
  unreadCount?: number;
  notificationIdentifier?: string;
}

export interface NotificationState {
  version: 1;
  globalEnabled: boolean;
  hasOptedIn: boolean;
  androidPermissionRequestStarted: boolean;
  sources: Record<NotificationSource, NotificationSourceState>;
}

function emptySourceState(): NotificationSourceState {
  return { intentEnabled: false, baselineReady: false, deliveredIds: [] };
}

function sourceStates(create: (source: NotificationSource) => NotificationSourceState) {
  const sources = {} as NotificationState['sources'];
  for (const source of notificationSources) sources[source] = create(source);
  return sources;
}

export function defaultNotificationState(): NotificationState {
  return {
    version: 1,
    globalEnabled: false,
    hasOptedIn: false,
    androidPermissionRequestStarted: false,
    sources: sourceStates(emptySourceState)
  };
}

function stateFields(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function shortString(value: unknown) {
  return typeof value === 'string' && value.length <= 256 ? value : undefined;
}

function positiveGeneration(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

// Keep the v1 keys. Channel history and the inbox advance independently, so neither
// window can invalidate the other's receipts when the process restarts.
function normalizeDeliveredIds(values: unknown, linuxDo: boolean) {
  if (!Array.isArray(values) || !values.length) return [];
  const inbox = new Set<string>();
  const chat = linuxDo ? new Set<string>() : undefined;
  for (const value of values) {
    const id = shortString(value);
    if (!id) continue;
    const receipts = chat && isChatReceipt(id) ? chat : inbox;
    if (receipts.size < MAX_DELIVERED_IDS) receipts.add(id);
    if (inbox.size === MAX_DELIVERED_IDS && (!chat || chat.size === MAX_DELIVERED_IDS)) break;
  }
  return chat ? [...inbox, ...chat] : [...inbox];
}

function normalizeSourceState(source: NotificationSource, value: unknown): NotificationSourceState {
  const data = stateFields(value);
  const key = shortString(data.identityKey);
  const identityKey = key?.startsWith(`${source}:`) ? key : undefined;
  const lastSuccessAt = shortString(data.lastSuccessAt);
  const notificationIdentifier = shortString(data.notificationIdentifier);
  const unreadCount = Number(data.unreadCount);
  const deliveryGeneration = positiveGeneration(data.deliveryGeneration);
  const identityGeneration = positiveGeneration(data.identityGeneration);
  const baselineReady = data.baselineReady === true;
  const nodeSeekV2 = source === 'nodeseek' && data.nodeSeekDeliveryVersion === 2;
  const nodeSeekEmptyAt = nodeSeekV2 && baselineReady && identityKey && shortString(data.nodeSeekEmptyAt);
  const check = identityKey && data.backgroundCheck ? backgroundCheck.safeParse(data.backgroundCheck) : undefined;
  const chat =
    baselineReady && source === 'linuxdo' && identityKey && data.chat != null
      ? chatDeliveryStateSchema.safeParse(data.chat)
      : undefined;
  return {
    intentEnabled: data.intentEnabled === true,
    ...(identityKey ? { identityKey } : {}),
    ...(identityGeneration ? { identityGeneration } : {}),
    ...(deliveryGeneration ? { deliveryGeneration } : {}),
    baselineReady,
    ...(chat?.success ? { chat: chat.data } : {}),
    deliveredIds: normalizeDeliveredIds(data.deliveredIds, source === 'linuxdo'),
    ...(nodeSeekV2 ? { nodeSeekDeliveryVersion: 2 as const } : {}),
    ...(nodeSeekEmptyAt ? { nodeSeekEmptyAt } : {}),
    ...(lastSuccessAt ? { lastSuccessAt } : {}),
    ...(check?.success ? { backgroundCheck: check.data } : {}),
    ...(Number.isInteger(unreadCount) && unreadCount >= 0 ? { unreadCount } : {}),
    ...(notificationIdentifier ? { notificationIdentifier } : {})
  };
}

export function normalizeNotificationState(value: unknown): NotificationState {
  const data = stateFields(value);
  const rawSources = stateFields(data.sources);
  const hasOptedIn = data.hasOptedIn === true;
  const androidPermissionRequestStarted =
    typeof data.androidPermissionRequestStarted === 'boolean' ? data.androidPermissionRequestStarted : hasOptedIn;
  return {
    version: 1,
    globalEnabled: data.globalEnabled === true,
    hasOptedIn,
    androidPermissionRequestStarted,
    sources: sourceStates((source) => normalizeSourceState(source, rawSources[source]))
  };
}

function parseNotificationState(raw: string | null) {
  if (raw === null) return defaultNotificationState();
  try {
    const stored = JSON.parse(raw) as Partial<NotificationState> | null;
    if (
      stored?.version !== 1 ||
      typeof stored.globalEnabled !== 'boolean' ||
      typeof stored.hasOptedIn !== 'boolean' ||
      !stored.sources ||
      typeof stored.sources !== 'object' ||
      Array.isArray(stored.sources)
    )
      throw Object.assign(new Error('通知存储格式损坏'), { reason: 'invalid_response' });
    return normalizeNotificationState(stored);
  } catch (error) {
    recordDiagnosticError('app', 'notification-state-load', error);
    throw Object.assign(new Error('通知存储格式损坏'), { reason: 'invalid_response' });
  }
}

async function readNotificationState(parse = parseNotificationState) {
  return parse(await AsyncStorage.getItem(NOTIFICATION_STORAGE_KEY));
}

export function loadNotificationState() {
  return readNotificationState();
}

async function persistNotificationState(state: NotificationState, previousRaw?: string | null) {
  const normalized = normalizeNotificationState(state);
  const raw = JSON.stringify(normalized);
  if (raw !== previousRaw) await AsyncStorage.setItem(NOTIFICATION_STORAGE_KEY, raw);
  return normalized;
}

let mutationQueue = Promise.resolve<unknown>(undefined);

function updateNotificationState(update: (state: NotificationState) => NotificationState | Promise<NotificationState>) {
  const operation = mutationQueue.then(async () => {
    const raw = await AsyncStorage.getItem(NOTIFICATION_STORAGE_KEY);
    const current = parseNotificationState(raw);
    const next = await update(current);
    return next === current ? current : persistNotificationState(next, raw);
  });
  mutationQueue = operation.catch(() => undefined);
  return operation;
}

function replaceSourceState(current: NotificationState, source: NotificationSource, next: NotificationSourceState) {
  return { ...current, sources: { ...current.sources, [source]: next } };
}

function restartNotificationDelivery(previous: NotificationSourceState) {
  return {
    deliveryGeneration: (previous.deliveryGeneration ?? 0) + 1,
    backgroundCheck: undefined,
    nodeSeekEmptyAt: undefined,
    baselineReady: false,
    chat: undefined,
    deliveredIds: []
  };
}

export function setGlobalNotificationIntent(enabled: boolean) {
  return updateNotificationState((current) => {
    const firstOptIn = enabled && !current.hasOptedIn;
    if (!firstOptIn && current.globalEnabled === enabled) return current;
    const sources = sourceStates((source) => {
      const previous = current.sources[source];
      return {
        ...previous,
        ...restartNotificationDelivery(previous),
        intentEnabled: previous.intentEnabled || (firstOptIn && firstOptInSources.has(source))
      };
    });
    return {
      ...current,
      globalEnabled: enabled,
      hasOptedIn: current.hasOptedIn || enabled,
      sources
    };
  });
}

export function markAndroidNotificationPermissionRequestStarted() {
  return updateNotificationState((current) => {
    if (current.androidPermissionRequestStarted) return current;
    return { ...current, androidPermissionRequestStarted: true };
  });
}

export function setSourceNotificationIntent(source: NotificationSource, enabled: boolean) {
  return updateNotificationState((current) => {
    const previous = current.sources[source];
    if (previous.intentEnabled === enabled) return current;
    return replaceSourceState(current, source, {
      ...previous,
      ...restartNotificationDelivery(previous),
      intentEnabled: enabled
    });
  });
}

export function confirmDisabledNotificationDismissal(
  source: NotificationSource,
  identityKey: string | undefined,
  identifier: string
) {
  return updateNotificationState((current) => {
    const state = current.sources[source];
    if (
      (current.globalEnabled && state.intentEnabled) ||
      state.identityKey !== identityKey ||
      state.notificationIdentifier !== identifier
    )
      return current;
    return replaceSourceState(current, source, { ...state, notificationIdentifier: undefined });
  });
}

export type NotificationContentDisableGuard = {
  identityKey: string | undefined;
  deliveryGeneration: number;
  identityGeneration?: number;
  sourceStillDisabled?(): Promise<boolean>;
};

export function clearNotificationSourceForContentDisable(
  source: NotificationSource,
  guard: NotificationContentDisableGuard
) {
  return updateNotificationState(async (current) => {
    const previous = current.sources[source];
    const { identityKey, intentEnabled } = previous;
    const owned =
      guard.identityGeneration === undefined
        ? ownsNotificationDelivery(previous, guard)
        : previous.identityKey === guard.identityKey && (previous.identityGeneration ?? 0) === guard.identityGeneration;
    if (!owned || (guard.sourceStillDisabled && !(await guard.sourceStillDisabled()))) return current;
    return replaceSourceState(current, source, {
      intentEnabled,
      ...(identityKey ? { identityKey } : {}),
      ...(previous.identityGeneration ? { identityGeneration: previous.identityGeneration } : {}),
      ...restartNotificationDelivery(previous)
    });
  });
}

// Only these validated, persisted fields affect the chat decision. A concurrent
// unread-count update need not rebuild it, a changed baseline or receipt must.
function chatProgress(source: NotificationSourceState) {
  return JSON.stringify([
    source.identityKey,
    source.baselineReady,
    source.chat,
    source.deliveredIds.filter(isChatReceipt)
  ]);
}

export function advanceNotificationDelivery(
  previous: NotificationSourceState | undefined,
  identityKey: string,
  scannedIds: string[],
  { chat }: Pick<NotificationDeliveryScanFields, 'chat'> = {}
) {
  const identityChanged = previous?.identityKey !== identityKey;
  // Older NodeSeek clients persisted timestamp fallbacks before recognizing the site's max_id.
  const nodeSeek = identityKey.startsWith('nodeseek:');
  const legacyNodeSeekMessages = nodeSeek && previous?.deliveredIds.some((id) => id.startsWith('message:fallback:'));
  const baselineReady = previous?.baselineReady === true && !identityChanged && !legacyNodeSeekMessages;
  const known = new Set(baselineReady ? previous?.deliveredIds : undefined);
  if (nodeSeek && baselineReady && !previous?.nodeSeekDeliveryVersion) {
    // An old numeric ID could denote a comment or a server row. Prefer exact
    // matches throughout the scan, then replace each remaining old key at most once.
    const scanned = new Set(scannedIds);
    for (const id of scanned) {
      const [group, kind, row] = id.split(':', 3);
      if ((group !== 'at-me' && group !== 'reply-to-me') || kind !== 'row' || !row) continue;
      const legacy = group + ':' + row;
      if (!scanned.has(legacy) && known.delete(legacy)) known.add(id);
    }
  }
  const existingChat = baselineReady ? previous?.chat : undefined;
  const linuxDo = identityKey.startsWith('linuxdo:');
  const chatDelivery =
    chat && linuxDo
      ? chat.prepared && previous && !identityChanged && chat.prepared.progress === chatProgress(previous)
        ? chat.prepared.decision
        : decideChatDelivery(existingChat, chat, known)
      : undefined;
  const delivered = new Set<string>();
  const newIds: string[] = [];
  for (const id of scannedIds) {
    if (delivered.size >= MAX_DELIVERED_IDS) break;
    if (!id || delivered.has(id)) continue;
    // Seed the whole observed window silently. A deferred new ID must remain unacknowledged for the next poll.
    if (baselineReady && !known.has(id)) {
      if (newIds.length >= NOTIFICATION_DELIVERY_ROW_LIMIT) continue;
      newIds.push(id);
    }
    delivered.add(id);
  }
  if (chatDelivery) {
    for (const row of chatDelivery.rows) {
      newIds.push(row.id);
      delivered.add(row.id);
    }
    for (const id of chatDelivery.settled) delivered.add(id);
  }
  return {
    newIds,
    chatRows: chatDelivery?.rows ?? [],
    state: {
      ...(previous || emptySourceState()),
      identityKey,
      baselineReady: true,
      chat: chatDelivery?.state ?? existingChat,
      ...(nodeSeek ? { nodeSeekDeliveryVersion: 2 as const } : {}),
      deliveredIds: normalizeDeliveredIds([...delivered, ...known], linuxDo)
    }
  };
}

export interface NotificationDeliveryCommit {
  expectedNewIds: readonly string[];
  previousIdentifier: string | undefined;
  notificationIdentifier: string;
}

export interface NotificationDeliveryScanFields {
  lastSuccessAt: string;
  flow?: 'foreground' | 'background';
  chat?: ChatDeliveryScan & {
    prepared?: { progress: string; decision: ReturnType<typeof decideChatDelivery> };
  };
  nodeSeekCountOnly?: boolean;
}

export type NotificationDeliveryScope = Readonly<{ identityKey: string; deliveryGeneration: number }>;

function intendedIdentity(source: NotificationSourceState) {
  return source.intentEnabled ? source.identityKey : undefined;
}

export function notificationBackgroundRegistration(
  state: NotificationState,
  permissionGranted: boolean,
  deliveryIdentities: Partial<Record<NotificationSource, string>>
) {
  const eligibleSources = notificationSources.filter((source) => {
    const identity = intendedIdentity(state.sources[source]);
    return identity && identity === deliveryIdentities[source];
  });
  return {
    eligibleSources,
    permissionGranted,
    shouldRun: state.globalEnabled && permissionGranted && eligibleSources.length > 0
  } as const;
}

export function readNotificationDeliveryScope(state: NotificationState, source: NotificationSource) {
  const sourceState = state.sources[source];
  const identityKey = intendedIdentity(sourceState);
  return state.globalEnabled && identityKey
    ? { identityKey, deliveryGeneration: sourceState.deliveryGeneration ?? 0 }
    : undefined;
}

function ownsNotificationDelivery(
  sourceState: Pick<NotificationSourceState, 'identityKey' | 'deliveryGeneration'>,
  scope: Pick<NotificationContentDisableGuard, 'identityKey' | 'deliveryGeneration'>
) {
  return (
    sourceState.identityKey === scope.identityKey && (sourceState.deliveryGeneration ?? 0) === scope.deliveryGeneration
  );
}

export function notificationDeliveryAllowed(
  state: NotificationState,
  source: NotificationSource,
  scope: NotificationDeliveryScope
) {
  const current = readNotificationDeliveryScope(state, source);
  return current !== undefined && ownsNotificationDelivery(current, scope);
}

function backgroundResult(
  before: NotificationBackgroundCheck | undefined,
  at: string,
  outcome: NotificationBackgroundCheck['outcome']
): NotificationBackgroundCheck {
  const lastSuccessAt = before?.outcome === 'success' ? before.at : before?.lastSuccessAt;
  return { at, outcome, ...(outcome !== 'success' && lastSuccessAt ? { lastSuccessAt } : {}) };
}

export function recordBackgroundFailure(
  source: NotificationSource,
  scope: NotificationDeliveryScope,
  outcome: NotificationBackgroundFailure
) {
  const at = new Date().toISOString();
  return updateNotificationState((state) => {
    if (!notificationDeliveryAllowed(state, source, scope)) return state;
    const row = state.sources[source];
    return replaceSourceState(state, source, {
      ...row,
      backgroundCheck: backgroundResult(row.backgroundCheck, at, outcome)
    });
  });
}

function notificationDeliveryPlanMatches(
  advanced: ReturnType<typeof advanceNotificationDelivery>,
  plan?: Pick<NotificationDeliveryCommit, 'expectedNewIds' | 'previousIdentifier'>
) {
  if (!plan) return advanced.newIds.length === 0;
  return (
    advanced.state.notificationIdentifier === plan.previousIdentifier &&
    advanced.newIds.length === plan.expectedNewIds.length &&
    advanced.newIds.every((id, index) => id === plan.expectedNewIds[index])
  );
}

// The validated identity includes the source. Android can reuse a slot after two commits.
const currentDelivery = new Map<string, symbol>();

// Rollback may restore delivery progress, never a newer permission or unread snapshot.
type DeliveryProgress = Pick<
  NotificationSourceState,
  'baselineReady' | 'deliveredIds' | 'chat' | 'nodeSeekDeliveryVersion' | 'nodeSeekEmptyAt' | 'backgroundCheck'
>;

export function recordNotificationDelivery(
  source: NotificationSource,
  scope: NotificationDeliveryScope,
  scannedIds: string[],
  fields: NotificationDeliveryScanFields,
  delivery?: NotificationDeliveryCommit,
  assertCurrent?: () => Promise<unknown>
) {
  let newIds: string[] = [];
  let previous: DeliveryProgress | undefined;
  const operation = updateNotificationState(async (current) => {
    const sourceState = current.sources[source];
    if (!notificationDeliveryAllowed(current, source, scope)) return current;
    if (assertCurrent) await assertCurrent();
    const advanced = advanceNotificationDelivery(sourceState, scope.identityKey, scannedIds, fields);
    newIds = advanced.newIds;
    if (!notificationDeliveryPlanMatches(advanced, delivery)) return current;
    const { baselineReady, chat, nodeSeekDeliveryVersion, nodeSeekEmptyAt, deliveredIds, backgroundCheck } =
      sourceState;
    const background = fields.flow === 'background';
    previous = {
      baselineReady,
      chat,
      nodeSeekDeliveryVersion,
      nodeSeekEmptyAt,
      deliveredIds,
      ...(background ? { backgroundCheck } : {})
    };
    const next = advanced.state;
    next.lastSuccessAt = fields.lastSuccessAt;
    if (source === 'nodeseek' && !fields.nodeSeekCountOnly)
      next.nodeSeekEmptyAt = scannedIds.length ? undefined : fields.lastSuccessAt;
    if (background) {
      const outcome = fields.chat?.incomplete ? 'chat-incomplete' : 'success';
      next.backgroundCheck = backgroundResult(backgroundCheck, fields.lastSuccessAt, outcome);
    }
    if (delivery) next.notificationIdentifier = delivery.notificationIdentifier;
    return replaceSourceState(current, source, next);
  });
  return operation.then((state) => {
    const token = delivery ? Symbol() : undefined;
    if (previous) {
      if (token) currentDelivery.set(scope.identityKey, token);
      else currentDelivery.delete(scope.identityKey);
    }
    return {
      state,
      newIds,
      committed: previous !== undefined,
      rollback() {
        if (!previous || !delivery) return Promise.resolve(state);
        return updateNotificationState((current) => {
          const sourceState = current.sources[source];
          if (
            currentDelivery.get(scope.identityKey) !== token ||
            !notificationDeliveryAllowed(current, source, scope) ||
            !sourceState.baselineReady ||
            sourceState.notificationIdentifier !== delivery.notificationIdentifier
          ) {
            return current;
          }
          return replaceSourceState(current, source, {
            ...sourceState,
            ...previous,
            notificationIdentifier: delivery.previousIdentifier
          });
        }).then((restored) => {
          if (
            currentDelivery.get(scope.identityKey) === token &&
            notificationDeliveryAllowed(restored, source, scope)
          ) {
            currentDelivery.delete(scope.identityKey);
          }
          return restored;
        });
      }
    };
  });
}

export function resetNotificationSourceIdentity(source: NotificationSource, identityKey?: string) {
  return updateNotificationState((current) => {
    const previous = current.sources[source];
    return replaceSourceState(current, source, {
      ...restartNotificationDelivery(previous),
      identityGeneration: (previous.identityGeneration ?? 0) + 1,
      intentEnabled: previous.intentEnabled,
      ...(identityKey ? { identityKey } : {})
    });
  });
}

export function recordNotificationSnapshot(
  source: NotificationSource,
  identityKey: string,
  unreadCount: number,
  lastSuccessAt: string,
  canCommit: () => boolean = () => true
) {
  return updateNotificationState((current) => {
    if (!canCommit()) return current;
    const previous = current.sources[source];
    return replaceSourceState(current, source, {
      ...previous,
      ...(previous.identityKey !== identityKey
        ? {
            identityGeneration: (previous.identityGeneration ?? 0) + 1,
            chat: undefined,
            backgroundCheck: undefined,
            nodeSeekEmptyAt: undefined
          }
        : {}),
      identityKey,
      unreadCount,
      lastSuccessAt
    });
  });
}

export async function rememberChatDeliveryWork(
  scope: NotificationDeliveryScope,
  observation: ChatDeliveryScan,
  assertCurrent: () => Promise<unknown>
) {
  let plan: ReturnType<typeof planChatDelivery> | undefined;
  const staged = await updateNotificationState(async (current) => {
    const source = current.sources.linuxdo;
    if (!notificationDeliveryAllowed(current, 'linuxdo', scope)) return current;
    await assertCurrent();
    const known = new Set(source.baselineReady ? source.deliveredIds : undefined);
    plan = planChatDelivery(source.chat, observation, known);
    if (!source.chat || !plan.work.length) return current;
    const chat = addChatWork(source.chat, plan.work, known);
    return replaceSourceState(current, 'linuxdo', { ...source, chat });
  });
  if (plan) return { ...plan, progress: chatProgress(staged.sources.linuxdo) };
}

export const notificationWorkerStore = {
  rememberChatDeliveryWork,

  load: readNotificationState,
  // Every request checks storage. Only identical bytes within this job can reuse a validated guard snapshot.
  createGuardReader() {
    let previous: { raw: string | null; state: NotificationState } | undefined;
    const parse = (raw: string | null) => {
      if (!previous || previous.raw !== raw) {
        const state = parseNotificationState(raw);
        // Protect every field consulted by notificationDeliveryAllowed from writes between checks.
        for (const source of notificationSources) Object.freeze(state.sources[source]);
        Object.freeze(state.sources);
        previous = { raw, state: Object.freeze(state) };
      }
      return previous.state;
    };
    return () => this.load(parse);
  },
  record: recordNotificationDelivery,
  clearForContentDisable: clearNotificationSourceForContentDisable
};
