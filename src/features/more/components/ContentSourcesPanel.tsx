import { AppSwitch as Switch } from '@/ui/controls/InputControls';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  AccessibilityInfo,
  Text,
  View,
  type AccessibilityActionEvent,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle
} from 'react-native';
import { GestureDetector, usePanGesture, type PanGestureConfig } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useSharedValue, type SharedValue } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { GripVertical, ListTree } from 'lucide-react-native';
import { sourceCatalog, type Source } from '@/domain/forum/sourceCatalog';
import type { ContentSourceEdit, ContentSourcePreference } from '@/domain/reader/contentSourcePreferences';
import { ExpandablePanel } from '@/ui/controls/ExpandableControls';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createMoreScreenStyles } from '../styles';

const DRAG_ACTIVATION_DELAY_MS = 350;

type RowLayout = { height: number; y: number };
type DragPosition = {
  phase: 'dragging' | 'submitting' | 'awaiting-commit';
  generation: number;
  originIndex: number;
  targetIndex: number;
  preferenceIdentity: string;
};

function nearestCenterIndex(centers: number[], value: number) {
  'worklet';
  let nearest = 0;
  for (let index = 1; index < centers.length; index += 1) {
    if (Math.abs(centers[index]! - value) < Math.abs(centers[nearest]! - value)) {
      nearest = index;
    }
  }
  return nearest;
}

function hasValidRowCenters(centers: number[], expectedCount: number) {
  if (centers.length !== expectedCount) return false;
  for (let index = 0; index < centers.length; index += 1) {
    const center = centers[index]!;
    if (!Number.isFinite(center) || (index > 0 && center <= centers[index - 1]!)) return false;
  }
  return true;
}

function previewRowIndex(index: number, originIndex: number, targetIndex: number) {
  'worklet';
  if (originIndex < index && index <= targetIndex) return index - 1;
  if (targetIndex <= index && index < originIndex) return index + 1;
  return index;
}

function SortableRow({
  active,
  activeStyle,
  children,
  currentIndex,
  dragPosition,
  dragTranslationY,
  hostIndex,
  onLayout,
  preferenceIdentity,
  rowCenters,
  style,
  testID,
  useIdentityTransform
}: {
  active: boolean;
  activeStyle: StyleProp<ViewStyle>;
  children: ReactNode;
  currentIndex: number;
  dragPosition: SharedValue<DragPosition | null>;
  dragTranslationY: SharedValue<number>;
  hostIndex: number;
  onLayout: (event: LayoutChangeEvent) => void;
  preferenceIdentity: string;
  rowCenters: SharedValue<number[]>;
  style: StyleProp<ViewStyle>;
  testID: string;
  useIdentityTransform: boolean;
}) {
  const animatedStyle = useAnimatedStyle(() => {
    if (useIdentityTransform) return { transform: [] };
    const centers = rowCenters.value;
    const hostCenter = centers[hostIndex];
    const position = dragPosition.value;
    const drag = position?.preferenceIdentity === preferenceIdentity ? position : null;
    const moving = currentIndex === drag?.originIndex;
    const projectedIndex = drag ? previewRowIndex(currentIndex, drag.originIndex, drag.targetIndex) : currentIndex;
    const targetCenter = centers[projectedIndex];
    const settledOffset = hostCenter === undefined || targetCenter === undefined ? 0 : targetCenter - hostCenter;
    // Reanimated Android requires an array here; [] resets the native transform to identity.
    if (!moving && settledOffset === 0) return { transform: [] };
    return {
      transform: [{ translateY: settledOffset + (moving ? dragTranslationY.value : 0) }]
    };
  }, [currentIndex, dragPosition, dragTranslationY, hostIndex, preferenceIdentity, rowCenters, useIdentityTransform]);

  return (
    <Animated.View onLayout={onLayout} style={[style, animatedStyle, active && activeStyle]} testID={testID}>
      {children}
    </Animated.View>
  );
}

function PanGestureBoundary({ children, config }: { children: ReactNode; config: PanGestureConfig }) {
  const gesture = usePanGesture(config);
  return <GestureDetector gesture={gesture}>{children}</GestureDetector>;
}

export function ContentSourcesPanel({
  expanded,
  reorderable,
  preferences,
  onChange,
  onExpandedChange
}: {
  expanded: boolean;
  reorderable: boolean;
  preferences: ContentSourcePreference[];
  onChange: (edit: ContentSourceEdit) => void;
  onExpandedChange: (expanded: boolean) => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createMoreScreenStyles);
  const enabledCount = preferences.filter((preference) => preference.enabled).length;
  const expandedRef = useCommittedRef(expanded);
  const canReorderRef = useCommittedRef(expanded && reorderable);
  const preferencesRef = useCommittedRef(preferences);
  const onChangeRef = useCommittedRef(onChange);
  const hostSourcesRef = useRef(preferences.map(({ source }) => source));
  const hostSources = hostSourcesRef.current;
  const [rowLayouts] = useState(() => new Map<Source, RowLayout>());
  const dragGenerationRef = useRef(0);
  const gestureGeneration = useSharedValue(0);
  const rowCenters = useSharedValue<number[]>([]);
  const dragPosition = useSharedValue<DragPosition | null>(null);
  const dragTranslationY = useSharedValue(0);
  const [draggingSource, setDraggingSource] = useState<Source | null>(null);
  const [screenReaderEnabled, setScreenReaderEnabled] = useState<boolean | null>(null);
  const screenReaderEnabledRef = useRef<boolean | null>(null);
  const preferenceIdentity = preferences.map(({ source, enabled }) => `${source}:${enabled}`).join('|');
  const preferenceIdentityRef = useCommittedRef(preferenceIdentity);
  const preferenceCount = preferences.length;
  const updateCenters = useCallback(
    (order: readonly Source[]) => {
      const centers = order.map((source) => {
        const layout = rowLayouts.get(source);
        return layout ? layout.y + layout.height / 2 : Number.NaN;
      });
      rowCenters.value = hasValidRowCenters(centers, order.length) ? centers : [];
    },
    [rowCenters, rowLayouts]
  );

  const resetDrag = useCallback(() => {
    dragGenerationRef.current += 1;
    gestureGeneration.value = dragGenerationRef.current;
    setDraggingSource(null);
    dragPosition.value = null;
    dragTranslationY.value = 0;
  }, [dragPosition, dragTranslationY, gestureGeneration]);

  const resetDragAndHost = useCallback(() => {
    resetDrag();
    const nextHostSources = preferencesRef.current.map(({ source }) => source);
    if (
      nextHostSources.length === hostSourcesRef.current.length &&
      nextHostSources.every((source, index) => source === hostSourcesRef.current[index])
    )
      return;
    hostSourcesRef.current = nextHostSources;
    updateCenters(nextHostSources);
  }, [preferencesRef, resetDrag, updateCenters]);

  const applyScreenReaderMode = useCallback(
    (enabled: boolean) => {
      if (screenReaderEnabledRef.current === enabled) return;
      resetDragAndHost();
      screenReaderEnabledRef.current = enabled;
      setScreenReaderEnabled(enabled);
    },
    [resetDragAndHost]
  );

  useEffect(() => {
    let active = true;
    let screenReaderChangeObserved = false;
    const subscription = AccessibilityInfo.addEventListener('screenReaderChanged', (enabled) => {
      screenReaderChangeObserved = true;
      if (active) applyScreenReaderMode(enabled);
    });
    void AccessibilityInfo.isScreenReaderEnabled()
      .then((enabled) => {
        if (active && !screenReaderChangeObserved) applyScreenReaderMode(enabled);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      subscription.remove();
    };
  }, [applyScreenReaderMode]);

  useLayoutEffect(() => {
    resetDrag();
    return () => {
      // Invalidate already queued drops before another preference order, panel or unmount takes over.
      dragGenerationRef.current += 1;
    };
  }, [expanded, preferenceIdentity, reorderable, resetDrag]);
  const usePreferenceNativeOrder = screenReaderEnabled !== false;
  const draggingEnabled = expanded && reorderable && screenReaderEnabled === false;

  const move = (source: Source, offset: -1 | 1) => {
    if (!canReorderRef.current) return;
    const current = preferencesRef.current;
    const index = current.findIndex((preference) => preference.source === source);
    if (index < 0 || !current[index + offset]) return;
    onChangeRef.current({ kind: 'move-source', source, offset });
  };

  const ownsGesture = (generation: number) =>
    canReorderRef.current &&
    screenReaderEnabledRef.current === false &&
    dragGenerationRef.current === generation &&
    preferenceIdentityRef.current === preferenceIdentity;

  const beginDrag = (source: Source, generation: number) => {
    if (ownsGesture(generation)) setDraggingSource(source);
  };

  const finishDrag = (source: Source, originIndex: number, targetIndex: number | null, generation: number) => {
    if (!ownsGesture(generation)) return;
    const position = dragPosition.value;
    if (targetIndex === null && position) return;
    if (targetIndex !== null && position?.phase !== 'submitting') return;
    setDraggingSource(null);
    if (targetIndex === null) return;
    const current = preferencesRef.current;
    const target = current[targetIndex]?.source;
    if (position && target && target !== source && current[originIndex]?.source === source) {
      dragPosition.value = { ...position, phase: 'awaiting-commit' };
      try {
        onChangeRef.current({ kind: 'drop-source', source, target, fromOrder: current.map((item) => item.source) });
      } catch (error) {
        if (ownsGesture(generation)) resetDrag();
        throw error;
      }
    } else {
      resetDrag();
    }
  };
  const visibleHostSources = usePreferenceNativeOrder ? preferences.map(({ source }) => source) : hostSources;

  return (
    <ExpandablePanel
      quiet
      testID="more-content-sources"
      title="内容源"
      meta={`${enabledCount}/${preferences.length} 已启用`}
      icon={ListTree}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
    >
      <View>
        {visibleHostSources.map((source, hostIndex) => {
          const index = preferences.findIndex((preference) => preference.source === source);
          const preference = preferences[index];
          if (!preference) return null;
          const label = sourceCatalog[preference.source].label;
          const first = index === 0;
          const last = index === preferences.length - 1;
          const dragGestureConfig: PanGestureConfig = {
            enabled: draggingEnabled,
            activateAfterLongPress: DRAG_ACTIVATION_DELAY_MS,
            onActivate: () => {
              'worklet';
              const centers = rowCenters.value;
              const previous = dragPosition.value;
              if (
                !draggingEnabled ||
                (previous && previous.phase !== 'awaiting-commit') ||
                centers.length !== preferenceCount
              )
                return;
              const generation = gestureGeneration.value;
              dragPosition.value = {
                phase: 'dragging',
                generation,
                originIndex: index,
                targetIndex: index,
                preferenceIdentity
              };
              dragTranslationY.value = 0;
              scheduleOnRN(beginDrag, preference.source, generation);
            },
            onUpdate: ({ translationY }) => {
              'worklet';
              const position = dragPosition.value;
              if (
                position?.phase !== 'dragging' ||
                position.originIndex !== index ||
                position.preferenceIdentity !== preferenceIdentity
              )
                return;
              const centers = rowCenters.value;
              if (!Number.isFinite(translationY) || centers.length !== preferenceCount) {
                dragPosition.value = null;
                dragTranslationY.value = 0;
                scheduleOnRN(finishDrag, preference.source, index, null, position.generation);
                return;
              }
              const originCenter = centers[index]!;
              const minTranslation = centers[0]! - originCenter;
              const maxTranslation = centers[centers.length - 1]! - originCenter;
              const clampedTranslation = Math.max(minTranslation, Math.min(maxTranslation, translationY));
              const targetIndex = nearestCenterIndex(centers, originCenter + clampedTranslation);
              dragTranslationY.value = clampedTranslation;
              if (position.targetIndex !== targetIndex) {
                dragPosition.value = { ...position, targetIndex };
              }
            },
            onFinalize: (event) => {
              'worklet';
              const position = dragPosition.value;
              if (
                position?.phase !== 'dragging' ||
                position.originIndex !== index ||
                position.preferenceIdentity !== preferenceIdentity
              )
                return;
              const { targetIndex } = position;
              const centers = rowCenters.value;
              const success =
                !event.canceled &&
                centers.length === preferenceCount &&
                targetIndex !== index &&
                targetIndex >= 0 &&
                targetIndex < centers.length;
              if (success) {
                dragTranslationY.value = centers[targetIndex]! - centers[index]!;
                dragPosition.value = { ...position, phase: 'submitting' };
              } else {
                dragPosition.value = null;
                dragTranslationY.value = 0;
              }
              scheduleOnRN(finishDrag, preference.source, index, success ? targetIndex : null, position.generation);
            }
          };
          const accessibilityActions = !reorderable
            ? []
            : [
                ...(first ? [] : [{ name: 'moveUp', label: '上移' }]),
                ...(last ? [] : [{ name: 'moveDown', label: '下移' }])
              ];
          const handleAccessibilityAction = (event: AccessibilityActionEvent) => {
            if (event.nativeEvent.actionName === 'moveUp') move(preference.source, -1);
            if (event.nativeEvent.actionName === 'moveDown') move(preference.source, 1);
          };
          return (
            <SortableRow
              active={!usePreferenceNativeOrder && draggingSource === source}
              activeStyle={styles.contentSourceRowDragging}
              currentIndex={index}
              dragPosition={dragPosition}
              dragTranslationY={dragTranslationY}
              hostIndex={hostIndex}
              key={preference.source}
              onLayout={({ nativeEvent }) => {
                const { height, y } = nativeEvent.layout;
                const previous = rowLayouts.get(source);
                if (previous?.height === height && previous.y === y) return;
                rowLayouts.set(source, { height, y });
                updateCenters(visibleHostSources);
              }}
              preferenceIdentity={preferenceIdentity}
              rowCenters={rowCenters}
              style={[styles.contentSourceRow, index > 0 && styles.appearanceSettingRowDivided]}
              testID={`content-source-row-${preference.source}`}
              useIdentityTransform={usePreferenceNativeOrder}
            >
              <View style={styles.contentSourceCopy}>
                <Text style={styles.appearanceSettingLabel}>{label}</Text>
              </View>
              <View style={styles.contentSourceActions}>
                <Switch
                  accessibilityLabel={`${label} 内容源开关`}
                  accessibilityRole="switch"
                  accessibilityState={{ checked: preference.enabled }}
                  value={preference.enabled}
                  style={styles.appearanceSwitch}
                  onValueChange={(enabled) => {
                    if (!expandedRef.current) return;
                    onChangeRef.current({ kind: 'set-source-enabled', source: preference.source, enabled });
                  }}
                />
                <PanGestureBoundary config={dragGestureConfig}>
                  <View
                    accessible
                    accessibilityActions={accessibilityActions}
                    accessibilityHint={reorderable ? '长按并拖动可调整顺序' : undefined}
                    accessibilityLabel={`拖动排序：${label}，第 ${index + 1} 项，共 ${preferences.length} 项`}
                    accessibilityRole="button"
                    accessibilityState={{ disabled: !reorderable }}
                    onAccessibilityAction={handleAccessibilityAction}
                    style={styles.contentSourceDragHandle}
                    testID={`content-source-drag-${preference.source}`}
                  >
                    <GripVertical color={theme.muted} size={22} strokeWidth={1.8} />
                  </View>
                </PanGestureBoundary>
              </View>
            </SortableRow>
          );
        })}
      </View>
    </ExpandablePanel>
  );
}
