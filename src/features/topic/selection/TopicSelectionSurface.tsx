import { fillSpace } from '@/ui/theme/layout';
import { requireNativeViewManager } from 'expo-modules-core';
import {
  createContext,
  type ComponentType,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import { type NativeSyntheticEvent, Platform, View, type ViewProps, type ViewInstance } from 'react-native';
import Animated, { cancelAnimation, type SharedValue, useEvent, useSharedValue } from 'react-native-reanimated';
import { useTopicSelectionBackReport } from '../useTopicRouteBeforeRemove';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useCommittedRef, useCommitRefValue } from '@/ui/hooks/useCommittedRef';
import { beginDiagnosticTrace, finishDiagnosticTrace, recordDiagnosticError } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';

export type TopicSelectionItem = Readonly<{
  documentId: 'opening' | 'title';
  rowKey: string;
  selectionToken: string;
}>;

type NativeSelectionRow = TopicSelectionItem & { nativeId: string };
type SelectionDrag = { revision: string; dragId: number; active: boolean };
type SelectionHorizontalTarget = { offset: SharedValue<number>; maximum: SharedValue<number> };
type SelectionHorizontalScroll = { revision: string; dragId: number; targetId: string; offsetDp: number };
type SelectionAutoScroll = { revision: string; dragId: number; delta: number };

type NativeForumSelectionProps = {
  accessible: boolean;
  children: ReactNode;
  enabled: boolean;
  revision: string;
  rows: readonly NativeSelectionRow[];
  horizontalTargets: readonly string[];
  style: ViewProps['style'];
  testID?: string;
  onAutoScroll?: (event: NativeSyntheticEvent<SelectionAutoScroll>) => void;
  onSelectionDragChange?: (event: NativeSyntheticEvent<SelectionDrag>) => void;
  onHorizontalAutoScroll?: (event: NativeSyntheticEvent<SelectionHorizontalScroll>) => void;
  onSelectionChange?: (event: NativeSyntheticEvent<{ active: boolean; revision: string }>) => void;
  onSelectionError?: (event: NativeSyntheticEvent<{ code: string; revision: string }>) => void;
};

type NativeForumSelectionRef = ViewInstance & { cancelSelection?: () => Promise<void> };

type NativeSelectionComponent = ComponentType<
  NativeForumSelectionProps & { ref?: RefObject<NativeForumSelectionRef | null> }
>;
let NativeForumSelection: NativeSelectionComponent | null = null;
let moduleUnavailableReported = false;

function recordSelectionError(selectionError: DiagnosticFields['selectionError']) {
  const trace = beginDiagnosticTrace('topic', 'selection-error');
  finishDiagnosticTrace(trace, 'failure', {
    selectionError,
    reason: selectionError === 'module-unavailable' ? 'unsupported' : 'invalid_response'
  });
}
if (Platform.OS === 'android') {
  try {
    NativeForumSelection = Animated.createAnimatedComponent(
      requireNativeViewManager<NativeForumSelectionProps & { ref?: RefObject<NativeForumSelectionRef | null> }>(
        'ForumContentSelection'
      )
    ) as NativeSelectionComponent;
  } catch {
    // The stable per-TextView and reply-copy paths remain available without the optional native module.
  }
}

type TopicSelectionContextValue = {
  cancelSelection: (() => void) | null;
  rowIds: ReadonlyMap<string, string> | null;
  sessionHash: number;
  registerHorizontalTarget: (id: string, target: SelectionHorizontalTarget) => () => void;
};

const TopicSelectionContext = createContext<TopicSelectionContextValue>({
  cancelSelection: null,
  rowIds: null,
  sessionHash: 0,
  registerHorizontalTarget: () => () => undefined
});
const TopicSelectionRowContext = createContext(false);

const FNV_OFFSET = 0x811c9dc5 | 0;

function hashPart(part: string, hash = FNV_OFFSET) {
  for (let i = 0; i < part.length; i++) hash = Math.imul(hash ^ part.charCodeAt(i), 0x01000193);
  return Math.imul(hash, 0x01000193); // NUL separator after every part.
}

function nativeRowId(sessionHash: number, rowKey: string) {
  return `topic-selection-${(hashPart(rowKey, sessionHash) >>> 0).toString(36)}`;
}

function nativeRowsFor(sessionKey: string, items: readonly TopicSelectionItem[], existingIds?: Map<string, string>) {
  const rowIds = existingIds || new Map<string, string>();
  const sessionHash = hashPart(sessionKey);
  let revision = FNV_OFFSET;
  const rows = items.map((item) => {
    const nativeId = existingIds?.get(item.rowKey) ?? nativeRowId(sessionHash, item.rowKey);
    if (!existingIds) rowIds.set(item.rowKey, nativeId);
    revision = hashPart(item.documentId, revision);
    revision = hashPart(item.rowKey, revision);
    revision = hashPart(item.selectionToken, revision);
    return { ...item, nativeId };
  });
  const valid = rowIds.size === items.length && !rowIds.has('');
  const documentKey = `${sessionKey}:${(revision >>> 0).toString(36)}`;
  return { sessionKey, sessionHash, documentKey, rows, rowIds, valid };
}

export function TopicSelectionSurface({
  active: routeActive,
  children,
  items,
  listRef,
  sessionKey
}: {
  active: boolean;
  children: ReactNode;
  items: readonly TopicSelectionItem[];
  listRef: RefObject<{
    getAbsoluteLastScrollOffset: () => number;
    scrollToOffset: (options: { animated: boolean; offset: number }) => void;
  } | null>;
  sessionKey: string;
}) {
  const committed = useRef<ReturnType<typeof nativeRowsFor> | null>(null);
  const snapshot = useMemo(() => {
    const previous = committed.current;
    const sameRows =
      previous?.sessionKey === sessionKey &&
      previous.rows.length === items.length &&
      items.every((item, index) => item.rowKey === previous.rows[index].rowKey);
    if (!sameRows) return nativeRowsFor(sessionKey, items);
    const unchanged = items.every((item, index) => {
      const row = previous.rows[index];
      return item.documentId === row.documentId && item.selectionToken === row.selectionToken;
    });
    return unchanged ? previous : nativeRowsFor(sessionKey, items, previous.rowIds);
  }, [items, sessionKey]);
  useCommitRefValue(committed, snapshot);
  const { documentKey } = snapshot;
  const nativeRef = useRef<NativeForumSelectionRef | null>(null);
  const nativeEnabled = Boolean(
    Platform.OS === 'android' && NativeForumSelection && routeActive && snapshot.valid && snapshot.rows.length > 0
  );
  const surfaceId = useId();
  const lifecycleKey = `${documentKey}:${nativeEnabled}`;
  const [document, setDocument] = useState({ key: lifecycleKey, generation: 0 });
  if (document.key !== lifecycleKey) setDocument({ key: lifecycleKey, generation: document.generation + 1 });
  const revision = `${documentKey}:${surfaceId}:${document.generation}`;
  const [horizontalTargets, setHorizontalTargets] = useState<Record<string, SelectionHorizontalTarget>>({});
  const registerHorizontalTarget = useCallback((id: string, target: SelectionHorizontalTarget) => {
    setHorizontalTargets((current) => ({ ...current, [id]: target }));
    return () =>
      setHorizontalTargets((current) => {
        if (current[id] !== target) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
  }, []);
  const drag = useSharedValue<SelectionDrag>({ revision: '', dragId: 0, active: false });
  const eventBinding = useCommittedRef({ revision, nativeEnabled, horizontalTargets });
  const revisionChanged =
    eventBinding.current.revision !== revision || eventBinding.current.nativeEnabled !== nativeEnabled;
  const horizontalTargetIds = useMemo(() => Object.keys(horizontalTargets), [horizontalTargets]);
  const onSelectionDragChange = useEvent<NativeSyntheticEvent<SelectionDrag>>(
    (event) => {
      'worklet';
      if (event.revision !== revision || !nativeEnabled || !Number.isFinite(event.dragId)) return;
      if (event.dragId < drag.value.dragId && drag.value.revision === revision) return;
      if (event.dragId === drag.value.dragId && drag.value.revision === revision && event.active) return;
      drag.set({ revision, dragId: event.dragId, active: event.active });
    },
    ['onSelectionDragChange'],
    revisionChanged
  );
  const onHorizontalAutoScroll = useEvent<NativeSyntheticEvent<SelectionHorizontalScroll>>(
    (event) => {
      'worklet';
      if (
        !nativeEnabled ||
        event.revision !== revision ||
        !drag.value.active ||
        drag.value.revision !== revision ||
        event.dragId !== drag.value.dragId ||
        !Number.isFinite(event.offsetDp)
      )
        return;
      const target = horizontalTargets[event.targetId];
      if (!target) return;
      cancelAnimation(target.offset);
      target.offset.set(Math.max(0, Math.min(target.maximum.value, event.offsetDp)));
    },
    ['onHorizontalAutoScroll'],
    revisionChanged || eventBinding.current.horizontalTargets !== horizontalTargets
  );
  const reportSelection = useTopicSelectionBackReport();
  const mounted = useRef(false);
  const cancelSelection = useCallback(() => {
    drag.set({ ...drag.value, active: false });
    reportSelection(null);
    // The native view may disappear before this queued command runs; the caller owns its rejection.
    void nativeRef.current?.cancelSelection?.().catch((error: unknown) => {
      recordDiagnosticError('topic', 'selection-error', error, { selectionError: 'cancel-command' });
    });
  }, [drag, reportSelection]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      reportSelection(null);
    };
  }, [reportSelection]);
  const onSelectionChange = useLatestCallback(
    ({ nativeEvent }: NativeSyntheticEvent<{ active: boolean; revision: string }>) => {
      if (
        !mounted.current ||
        !nativeEnabled ||
        nativeEvent.revision !== revision ||
        typeof nativeEvent.active !== 'boolean'
      )
        return;
      reportSelection(nativeEvent.active ? cancelSelection : null);
    }
  );
  const lastErrorRef = useRef('');
  const onSelectionError = useLatestCallback(
    ({ nativeEvent }: NativeSyntheticEvent<{ code: string; revision: string }>) => {
      if (!mounted.current || !nativeEnabled || nativeEvent.revision !== revision) return;
      const code = (
        [
          'blank-identity',
          'duplicate-native-id',
          'duplicate-row-key',
          'invalid-selection-token',
          'revision-reused',
          'copy-mapping-mismatch',
          'copy-denied',
          'system-actions-load',
          'system-action-run'
        ] as const
      ).find((value) => value === nativeEvent.code);
      if (!code || lastErrorRef.current === `${revision}:${code}`) return;
      lastErrorRef.current = `${revision}:${code}`;
      recordSelectionError(code);
    }
  );
  useEffect(() => {
    if (Platform.OS !== 'android' || !routeActive || !snapshot.rows.length) return;
    if (!NativeForumSelection && !moduleUnavailableReported) {
      moduleUnavailableReported = true;
      recordSelectionError('module-unavailable');
    } else if (!snapshot.valid)
      recordSelectionError(items.some((item) => !item.rowKey) ? 'blank-identity' : 'duplicate-row-key');
  }, [items, routeActive, snapshot]);

  useEffect(() => {
    cancelSelection();
  }, [cancelSelection, revision, routeActive]);

  const onAutoScroll = useLatestCallback(({ nativeEvent }: NativeSyntheticEvent<SelectionAutoScroll>) => {
    const list = listRef.current;
    const currentOffset = list?.getAbsoluteLastScrollOffset();
    const activeDrag = drag.value;
    if (
      !mounted.current ||
      !nativeEnabled ||
      nativeEvent.revision !== revision ||
      !activeDrag.active ||
      activeDrag.revision !== revision ||
      nativeEvent.dragId !== activeDrag.dragId ||
      !list ||
      typeof currentOffset !== 'number' ||
      !Number.isFinite(currentOffset) ||
      !Number.isFinite(nativeEvent.delta)
    )
      return;
    const offset = Math.max(0, currentOffset + nativeEvent.delta);
    if (offset === currentOffset) return;
    list.scrollToOffset({
      animated: false,
      offset
    });
  });
  const context = useMemo(
    () => ({
      cancelSelection: nativeEnabled ? cancelSelection : null,
      rowIds: nativeEnabled ? snapshot.rowIds : null,
      sessionHash: snapshot.sessionHash,
      registerHorizontalTarget
    }),
    [cancelSelection, nativeEnabled, snapshot.rowIds, snapshot.sessionHash, registerHorizontalTarget]
  );

  if (Platform.OS !== 'android' || !NativeForumSelection) {
    return <TopicSelectionContext.Provider value={context}>{children}</TopicSelectionContext.Provider>;
  }

  return (
    <TopicSelectionContext.Provider value={context}>
      <NativeForumSelection
        ref={nativeRef}
        accessible={false}
        enabled={nativeEnabled}
        revision={revision}
        rows={snapshot.valid ? snapshot.rows : []}
        horizontalTargets={horizontalTargetIds}
        style={fillSpace}
        testID="topic-selection-surface"
        onAutoScroll={onAutoScroll}
        onSelectionDragChange={onSelectionDragChange}
        onHorizontalAutoScroll={onHorizontalAutoScroll}
        onSelectionChange={onSelectionChange}
        onSelectionError={onSelectionError}
      >
        <View accessible={false} style={fillSpace} testID="topic-selection-content">
          {children}
        </View>
      </NativeForumSelection>
    </TopicSelectionContext.Provider>
  );
}

export function useTopicSelectionCancel() {
  return useContext(TopicSelectionContext).cancelSelection;
}

export function useTopicSelectionHorizontalTarget(offset: SharedValue<number>, maximum: SharedValue<number>) {
  const { rowIds, sessionHash, registerHorizontalTarget } = useContext(TopicSelectionContext);
  const opening = useContext(TopicSelectionRowContext);
  const id = useId();
  const nativeID = rowIds && opening ? `topic-horizontal-${(hashPart(id, sessionHash) >>> 0).toString(36)}` : undefined;
  useLayoutEffect(() => {
    if (nativeID) return registerHorizontalTarget(nativeID, { offset, maximum });
  }, [nativeID, offset, maximum, registerHorizontalTarget]);
  return nativeID;
}

export function useTopicSelectionRowRef(rowKey?: string) {
  const { rowIds } = useContext(TopicSelectionContext);
  const ref = useRef<ViewInstance>(null);
  const nativeID = rowKey ? rowIds?.get(rowKey) : undefined;
  return { active: rowKey === undefined ? Boolean(rowIds) : Boolean(nativeID), nativeID, ref };
}

export function TopicSelectionRowProvider({ active, children }: { active: boolean; children: ReactNode }) {
  return <TopicSelectionRowContext.Provider value={active}>{children}</TopicSelectionRowContext.Provider>;
}

export function useTopicSelectionRowActive() {
  return useContext(TopicSelectionRowContext);
}
