import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AccessibilityActionEvent } from 'react-native';
import { GestureStateManager, type GestureTouchEvent, usePanGesture } from 'react-native-gesture-handler';
import { cancelAnimation, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { runOnUISync, scheduleOnRN } from 'react-native-worklets';
import type { ResumableZoomRefType } from 'react-native-zoom-toolkit';
import { imagePreviewItemAt, type ImagePreviewItem, type ImagePreviewList } from '@/platform/media/imagePreviewCatalog';

const PAGE_SWIPE_DISTANCE_RATIO = 0.18;
const PAGE_SWIPE_VELOCITY = 800;
const PAGE_TRANSITION_DURATION_MS = 220;
const PULL_CLOSE_DISTANCE_RATIO = 0.25;
const PULL_CLOSE_VELOCITY = 1_200;
const GESTURE_DIRECTION_LOCK_DISTANCE = 12;
const FITTED_ZOOM = { zoomed: false, moving: false };

type VerticalPullState = {
  released: boolean;
  translateY: number;
  velocityY: number;
};

type PreviewRingPage = {
  index: number;
  item: ImagePreviewItem;
};

type PreviewRingRole = -1 | 0 | 1;

type PreviewRingState = {
  centerIndex: number;
  selectedIndex: number;
  slots: (PreviewRingPage | null)[];
};

type PreviewPageMotion =
  { phase: 'idle' } | { phase: 'settling'; stepId: number } | { phase: 'publishing'; stepId: number };

type PreviewPan =
  | { phase: 'idle' }
  | { phase: 'tracking' | 'holding'; epoch: number; startX: number; startY: number; origin: number }
  | { phase: 'horizontal'; epoch: number; startX: number; startY: number; origin: number }
  | { phase: 'vertical'; epoch: number };

function clampIndex(index: number, count: number) {
  'worklet';
  return Math.max(0, Math.min(count - 1, index));
}
function unresistedPage(page: number, count: number) {
  'worklet';
  const edge = clampIndex(page, count);
  return edge + (page - edge) * 4;
}
function dragOffset(page: number, current: number, count: number, width: number, motion: PreviewPageMotion) {
  'worklet';
  const edge = clampIndex(page, count);
  const distance = current - edge - (page - edge) / 4;
  return width * (motion.phase === 'publishing' ? Math.min(1, Math.max(-1, distance)) : distance);
}
function pageAtRelease(
  origin: number,
  event: { translationX: number; translationY: number; velocityX: number; velocityY: number },
  width: number,
  count: number
) {
  'worklet';
  const { translationX, translationY, velocityX, velocityY } = event;
  const fling = Math.abs(velocityX) >= PAGE_SWIPE_VELOCITY && Math.abs(velocityX) > Math.abs(velocityY);
  const drag =
    Math.abs(translationX) >= width * PAGE_SWIPE_DISTANCE_RATIO && Math.abs(translationX) > Math.abs(translationY);
  const delta = fling ? Math.sign(velocityX) : drag ? Math.sign(translationX) : 0;
  return clampIndex(Math.round(origin) - delta, count);
}

// 页码固定对应物理槽。接管动画时窗口可先移到相邻页，已确认的页仍留在窗口中。
function windowAt(preview: ImagePreviewList, centerIndex: number, selectedIndex = centerIndex): PreviewRingState {
  const slots: (PreviewRingPage | null)[] = [];
  for (let index = centerIndex - 1; index <= centerIndex + 1; index++) {
    slots[(index + 3) % 3] =
      index >= 0 && index < preview.items.length ? { index, item: imagePreviewItemAt(preview, index) } : null;
  }
  return { centerIndex, selectedIndex, slots };
}

export function previewSlotOffset(slot: number, center: number) {
  'worklet';
  const delta = (slot + 3 - (center % 3)) % 3;
  return delta === 2 ? -1 : delta;
}

type PageTurn =
  { phase: 'inactive' | 'idle' | 'publishing'; step: number } | { phase: 'moving'; step: number; zoomReset: boolean };

// React 只提交已发布的页面。待翻页目标完全归手势线程，回调延迟也不会覆盖新目标。
// 图库的选择跨媒体会话保留，手势和图片请求则随会话重建。
export function usePreviewGallery(preview: ImagePreviewList) {
  const [previewRing] = useState(() => new PreviewRingController(preview));
  return { preview, previewRing };
}

class PreviewRingController {
  ring: PreviewRingState;
  epoch = 0;
  private turn: PageTurn = { phase: 'inactive', step: -1 };
  private external?: number;

  constructor(private preview: ImagePreviewList) {
    this.ring = windowAt(preview, clampIndex(preview.index, preview.items.length));
  }
  get activeIndex() {
    return this.ring.selectedIndex;
  }
  get pendingIndex() {
    return this.external;
  }
  get itemCount() {
    return this.preview.items.length;
  }
  get transitioning() {
    return this.turn.phase === 'moving' || this.turn.phase === 'publishing';
  }
  activate(index?: number) {
    if (index !== undefined) {
      this.external = undefined;
      this.ring = windowAt(this.preview, index);
    } else if (this.ring.centerIndex !== this.activeIndex) {
      this.ring = windowAt(this.preview, this.activeIndex);
    }
    this.turn = { phase: 'idle', step: -1 };
    return ++this.epoch;
  }
  deactivate() {
    this.turn = { phase: 'inactive', step: -1 };
    return ++this.epoch;
  }
  isCurrentEpoch(epoch: number) {
    return this.epoch === epoch && this.turn.phase !== 'inactive';
  }
  commitPublished(ring: PreviewRingState) {
    if (this.turn.phase !== 'publishing' || this.ring !== ring) return null;
    const stepId = this.turn.step;
    this.turn = { phase: 'idle', step: stepId };
    return { epoch: this.epoch, stepId };
  }
  requestExternal(preview: ImagePreviewList, busy: () => boolean) {
    const index = clampIndex(preview.index, preview.items.length);
    const previous = this.preview;
    this.preview = preview;
    if (
      previous.items !== preview.items ||
      previous.contentSource !== preview.contentSource ||
      previous.displayOverride !== preview.displayOverride
    )
      return index;
    if (index === previous.index || (this.external === undefined && index === this.activeIndex)) return;
    this.external = index;
    if (!this.transitioning && !busy()) return index;
  }
  beginStep(epoch: number, step: number, zoomReset: boolean) {
    if (!this.isCurrentEpoch(epoch) || step <= this.turn.step) return false;
    this.turn = { phase: 'moving', step, zoomReset };
    return zoomReset;
  }
  cancelStep(epoch: number, step: number) {
    if (!this.isCurrentEpoch(epoch) || step < this.turn.step) return false;
    this.turn = { phase: 'idle', step };
    return true;
  }
  commitStep(epoch: number, step: number, kind: 'prepare' | 'select', index: number) {
    if (!this.isCurrentEpoch(epoch) || step < this.turn.step) return null;
    if (step === this.turn.step && this.turn.phase !== 'moving') return null;
    if (this.external !== undefined) return { kind: 'rebuild', index: this.external } as const;
    const leavingIndex = this.activeIndex;
    const selected = kind === 'select' ? index : leavingIndex;
    const shouldResetZoom = selected !== leavingIndex && !(this.turn.phase === 'moving' && this.turn.zoomReset);
    this.ring = windowAt(this.preview, index, selected);
    this.turn = { phase: 'publishing', step };
    return { kind: 'published', leavingIndex, ring: this.ring, shouldResetZoom } as const;
  }
}

export function usePreviewPager({
  preview,
  previewRing,
  width,
  height,
  onClose,
  onInteraction
}: {
  preview: ImagePreviewList;
  previewRing: PreviewRingController;
  width: number;
  height: number;
  onClose: () => void;
  onInteraction?: () => void;
}) {
  const previewCount = preview.items.length;
  const [ring, setRing] = useState(() => previewRing.ring);
  const activeIndex = ring.selectedIndex;
  const [activeZoom, setActiveZoom] = useState(FITTED_ZOOM);
  const [zoomRefs] = useState(() => new Map<number, ResumableZoomRefType>());
  const startRingStepRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  const overlayOpacity = useSharedValue(1);
  const pullTranslateY = useSharedValue(0);
  const closing = useSharedValue(false);
  const ringTranslateX = useSharedValue(0);
  const activeZoomScale = useSharedValue(1);
  const zoomGestureActive = useSharedValue(false);
  const lastInteractionAt = useSharedValue(0);
  const activeIndexOnUI = useSharedValue(activeIndex);
  const windowCenterOnUI = useSharedValue(activeIndex);
  const fingerPageOnUI = useSharedValue(activeIndex);
  const stepTargetOnUI = useSharedValue(activeIndex);
  const targetRevisionOnUI = useSharedValue(0);
  const itemCountOnUI = useSharedValue(previewCount);
  const ringEpochOnUI = useSharedValue(previewRing.epoch);
  const nextStepIdOnUI = useSharedValue(0);
  const mountedOnUI = useSharedValue(true);
  const pageMotion = useSharedValue<PreviewPageMotion>({ phase: 'idle' });
  const pan = useSharedValue<PreviewPan>({ phase: 'idle' });

  const pageIsBusy = useCallback(
    () =>
      runOnUISync(() => {
        'worklet';
        const gesture = pan.value.phase;
        return pageMotion.value.phase !== 'idle' || gesture === 'horizontal' || gesture === 'holding';
      }),
    [pageMotion, pan]
  );

  const activateRing = useCallback(
    (index?: number) => {
      const epoch = previewRing.activate(index);
      const currentRing = previewRing.ring;
      const currentIndex = currentRing.selectedIndex;
      const count = previewRing.itemCount;
      runOnUISync(() => {
        'worklet';
        mountedOnUI.value = true;
        ringEpochOnUI.value = epoch;
        itemCountOnUI.value = count;
        activeIndexOnUI.value = currentIndex;
        windowCenterOnUI.value = currentIndex;
        fingerPageOnUI.value = currentIndex;
        stepTargetOnUI.value = currentIndex;
        targetRevisionOnUI.value = 0;
        pan.value = { phase: 'idle' };
        pageMotion.value = { phase: 'idle' };
        ringTranslateX.value = 0;
        pullTranslateY.value = 0;
        overlayOpacity.value = 1;
        activeZoomScale.value = 1;
        zoomGestureActive.value = false;
      });
      setActiveZoom(FITTED_ZOOM);
      setRing(currentRing);
    },
    [
      activeIndexOnUI,
      windowCenterOnUI,
      activeZoomScale,
      fingerPageOnUI,
      itemCountOnUI,
      mountedOnUI,
      overlayOpacity,
      pageMotion,
      pan,
      previewRing,
      pullTranslateY,
      ringEpochOnUI,
      ringTranslateX,
      stepTargetOnUI,
      targetRevisionOnUI,
      zoomGestureActive
    ]
  );

  useLayoutEffect(() => {
    mountedRef.current = true;
    activateRing();
    return () => {
      mountedRef.current = false;
      const retiredEpoch = previewRing.deactivate();
      runOnUISync(() => {
        'worklet';
        mountedOnUI.value = false;
        ringEpochOnUI.value = retiredEpoch;
        pan.value = { phase: 'idle' };
        pageMotion.value = { phase: 'idle' };
        cancelAnimation(ringTranslateX);
      });
    };
  }, [activateRing, mountedOnUI, pageMotion, pan, previewRing, ringEpochOnUI, ringTranslateX]);

  useLayoutEffect(() => {
    const published = previewRing.commitPublished(ring);
    if (!published) return;
    runOnUISync(() => {
      'worklet';
      const motion = pageMotion.value;
      if (
        ringEpochOnUI.value === published.epoch &&
        motion.phase === 'publishing' &&
        motion.stepId === published.stepId
      ) {
        pageMotion.value = { phase: 'idle' };
        if (pan.value.phase === 'horizontal') {
          ringTranslateX.value = dragOffset(
            fingerPageOnUI.value,
            windowCenterOnUI.value,
            itemCountOnUI.value,
            width,
            pageMotion.value
          );
        }
      }
    });
  }, [
    fingerPageOnUI,
    itemCountOnUI,
    pageMotion,
    pan,
    previewRing,
    ring,
    ringEpochOnUI,
    ringTranslateX,
    width,
    windowCenterOnUI
  ]);

  const rebuildRing = useCallback(
    (index: number) => {
      zoomRefs.get(previewRing.activeIndex)?.reset(false);
      activateRing(index);
    },
    [activateRing, previewRing, zoomRefs]
  );

  useEffect(() => {
    const nextIndex = previewRing.requestExternal(preview, pageIsBusy);
    if (nextIndex !== undefined) rebuildRing(nextIndex);
  }, [pageIsBusy, preview, previewRing, rebuildRing]);

  const registerZoom = useCallback(
    (index: number, reference: ResumableZoomRefType | null) => {
      if (reference) {
        zoomRefs.set(index, reference);
      } else {
        zoomRefs.delete(index);
      }
    },
    [zoomRefs]
  );
  const reportInteraction = useCallback(() => {
    lastInteractionAt.value = performance.now();
    onInteraction?.();
  }, [lastInteractionAt, onInteraction]);
  const reportContinuousInteraction = useCallback(() => {
    'worklet';
    const now = performance.now();
    if (onInteraction && now - lastInteractionAt.value >= 1000) {
      lastInteractionAt.value = now;
      scheduleOnRN(onInteraction);
    }
  }, [lastInteractionAt, onInteraction]);
  const handleZoomGestureStart = useCallback(
    (index: number) => {
      if (previewRing.activeIndex !== index) return;
      zoomGestureActive.value = true;
      setActiveZoom((current) => (current.moving ? current : { ...current, moving: true }));
      reportInteraction();
    },
    [previewRing, reportInteraction, zoomGestureActive]
  );
  const applySettledZoom = useCallback(
    (scale: number) => {
      zoomGestureActive.value = false;
      const zoomed = Math.abs(scale - 1) > 0.001;
      setActiveZoom(zoomed ? { zoomed, moving: false } : FITTED_ZOOM);
    },
    [zoomGestureActive]
  );
  const resetZoomForIndex = useCallback(
    (index: number) => {
      zoomRefs.get(index)?.reset(false);
      activeZoomScale.value = 1;
      zoomGestureActive.value = false;
      setActiveZoom(FITTED_ZOOM);
    },
    [activeZoomScale, zoomGestureActive, zoomRefs]
  );
  const handleZoomGestureSettled = useCallback(
    (index: number, scale: number) => {
      if (previewRing.activeIndex !== index) return;
      if (zoomGestureActive.value) reportInteraction();
      applySettledZoom(scale);
    },
    [applySettledZoom, previewRing, reportInteraction, zoomGestureActive]
  );
  const handleZoomClamped = useCallback(
    (index: number, scale: number) => {
      if (previewRing.activeIndex !== index) return;
      activeZoomScale.value = scale;
      applySettledZoom(scale);
    },
    [activeZoomScale, applySettledZoom, previewRing]
  );
  useLayoutEffect(() => {
    zoomGestureActive.value = false;
  }, [activeIndex, zoomGestureActive]);
  const handleZoomUpdate = useCallback(
    (index: number, scale: number) => {
      'worklet';
      if (activeIndexOnUI.value === index) {
        activeZoomScale.value = scale;
        if (zoomGestureActive.value) reportContinuousInteraction();
      }
    },
    [activeIndexOnUI, activeZoomScale, reportContinuousInteraction, zoomGestureActive]
  );

  const markTransitionStarted = useCallback(
    (epoch: number, stepId: number, resetZoomNow: boolean) => {
      if (previewRing.beginStep(epoch, stepId, resetZoomNow)) {
        resetZoomForIndex(previewRing.activeIndex);
      }
    },
    [previewRing, resetZoomForIndex]
  );

  const cancelTransition = useCallback(
    (epoch: number, stepId: number) => {
      if (!previewRing.cancelStep(epoch, stepId)) return;
      if (previewRing.pendingIndex !== undefined) rebuildRing(previewRing.pendingIndex);
      else startRingStepRef.current?.();
    },
    [previewRing, rebuildRing]
  );

  const commitRingStep = useCallback(
    (epoch: number, stepId: number, kind: 'prepare' | 'select', targetIndex: number) => {
      const committed = previewRing.commitStep(epoch, stepId, kind, targetIndex);
      if (!committed) return;
      if (committed.kind === 'rebuild') {
        rebuildRing(committed.index);
        return;
      }
      if (committed.shouldResetZoom) resetZoomForIndex(committed.leavingIndex);
      setRing(committed.ring);
    },
    [previewRing, rebuildRing, resetZoomForIndex]
  );

  const publishWindowOnUI = useCallback(
    (stepId: number, direction: PreviewRingRole, kind: 'prepare' | 'select') => {
      'worklet';
      const target = windowCenterOnUI.value + direction;
      windowCenterOnUI.value = target;
      pageMotion.value = { phase: 'publishing', stepId };
      if (kind === 'select') {
        activeIndexOnUI.value = target;
        ringTranslateX.value = 0;
      } else {
        // The slot positions change origin together; the images stay at the same screen coordinates.
        ringTranslateX.value += direction * width;
      }
      scheduleOnRN(commitRingStep, ringEpochOnUI.value, stepId, kind, target);
    },
    [activeIndexOnUI, commitRingStep, pageMotion, ringEpochOnUI, ringTranslateX, width, windowCenterOnUI]
  );

  const settlePageOnUI = useCallback(
    (fromGesture: boolean) => {
      'worklet';
      if (!mountedOnUI.value || pageMotion.value.phase !== 'idle') return null;
      const epoch = ringEpochOnUI.value;
      const current = windowCenterOnUI.value;
      const desired = stepTargetOnUI.value;
      const revision = targetRevisionOnUI.value;
      const direction = desired === current ? 0 : desired > current ? 1 : -1;
      const selects = current + direction !== activeIndexOnUI.value;
      const stepId = nextStepIdOnUI.value + 1;
      nextStepIdOnUI.value = stepId;
      pageMotion.value = { phase: 'settling', stepId };
      if (selects) {
        activeZoomScale.value = 1;
        if (fromGesture) scheduleOnRN(markTransitionStarted, epoch, stepId, false);
      }
      ringTranslateX.value = withTiming(-direction * width, { duration: PAGE_TRANSITION_DURATION_MS }, (finished) => {
        const motion = pageMotion.value;
        if (
          !mountedOnUI.value ||
          ringEpochOnUI.value !== epoch ||
          motion.phase !== 'settling' ||
          motion.stepId !== stepId
        )
          return;
        if (!finished || (direction === 0 && !selects)) {
          pageMotion.value = { phase: 'idle' };
          if (current === activeIndexOnUI.value) ringTranslateX.value = 0;
          if (!finished && targetRevisionOnUI.value === revision) {
            targetRevisionOnUI.value = revision + 1;
            stepTargetOnUI.value = activeIndexOnUI.value;
          }
          scheduleOnRN(cancelTransition, epoch, stepId);
          return;
        }
        publishWindowOnUI(stepId, direction, 'select');
      });
      return selects ? { epoch, stepId } : null;
    },
    [
      activeIndexOnUI,
      activeZoomScale,
      cancelTransition,
      markTransitionStarted,
      mountedOnUI,
      nextStepIdOnUI,
      pageMotion,
      publishWindowOnUI,
      ringEpochOnUI,
      ringTranslateX,
      stepTargetOnUI,
      targetRevisionOnUI,
      width,
      windowCenterOnUI
    ]
  );

  const startRingStep = useCallback(() => {
    const epoch = previewRing.epoch;
    const current = previewRing.ring.centerIndex;
    const started = runOnUISync(() => {
      'worklet';
      if (
        !mountedOnUI.value ||
        ringEpochOnUI.value !== epoch ||
        current !== windowCenterOnUI.value ||
        pan.value.phase !== 'idle' ||
        (stepTargetOnUI.value === current && activeIndexOnUI.value === current && ringTranslateX.value === 0)
      )
        return null;
      return settlePageOnUI(false);
    });
    if (started) markTransitionStarted(started.epoch, started.stepId, true);
  }, [
    activeIndexOnUI,
    markTransitionStarted,
    mountedOnUI,
    pan,
    previewRing,
    ringEpochOnUI,
    ringTranslateX,
    settlePageOnUI,
    stepTargetOnUI,
    windowCenterOnUI
  ]);

  useLayoutEffect(() => {
    startRingStepRef.current = startRingStep;
  }, [startRingStep]);

  const resumePaging = useCallback(
    (epoch: number) => {
      if (previewRing.isCurrentEpoch(epoch) && !previewRing.transitioning && previewRing.pendingIndex === undefined) {
        startRingStep();
      }
    },
    [previewRing, startRingStep]
  );

  const stepRelativeOnUI = useCallback(
    (direction: -1 | 1) => {
      const epoch = previewRing.epoch;
      runOnUISync(() => {
        'worklet';
        if (!mountedOnUI.value || ringEpochOnUI.value !== epoch) return;
        stepTargetOnUI.value = clampIndex(stepTargetOnUI.value + direction, itemCountOnUI.value);
        targetRevisionOnUI.value += 1;
      });
      resumePaging(epoch);
    },
    [itemCountOnUI, mountedOnUI, previewRing, ringEpochOnUI, stepTargetOnUI, resumePaging, targetRevisionOnUI]
  );

  useEffect(() => {
    if (previewRing.transitioning) return;
    if (previewRing.pendingIndex !== undefined) {
      if (!pageIsBusy()) rebuildRing(previewRing.pendingIndex);
    } else startRingStep();
  }, [pageIsBusy, previewRing, rebuildRing, ring, startRingStep]);

  const handleAccessibilityAction = useCallback(
    (event: AccessibilityActionEvent) => {
      if (event.nativeEvent.actionName === 'increment') {
        stepRelativeOnUI(1);
      } else if (event.nativeEvent.actionName === 'decrement') {
        stepRelativeOnUI(-1);
      }
    },
    [stepRelativeOnUI]
  );

  const isMounted = useCallback(() => mountedRef.current, []);
  const closePreview = useCallback(() => {
    if (mountedRef.current) onClose();
  }, [onClose]);

  const resetVerticalPull = useCallback(() => {
    'worklet';
    pullTranslateY.value = withTiming(0);
    overlayOpacity.value = withTiming(1);
    if (!closing.value && stepTargetOnUI.value !== activeIndexOnUI.value) settlePageOnUI(true);
  }, [activeIndexOnUI, closing, overlayOpacity, pullTranslateY, settlePageOnUI, stepTargetOnUI]);

  const handleVerticalPull = useCallback(
    ({ released, translateY, velocityY }: VerticalPullState) => {
      'worklet';
      const distance = Math.max(0, translateY);
      pullTranslateY.value = distance;
      overlayOpacity.value = Math.max(0.2, 1 - distance / Math.max(1, height * 0.5));
      if (!released) return;
      if (distance >= height * PULL_CLOSE_DISTANCE_RATIO || velocityY >= PULL_CLOSE_VELOCITY) {
        if (!closing.value) {
          closing.value = true;
          scheduleOnRN(closePreview);
        }
        return;
      }
      resetVerticalPull();
    },
    [closePreview, closing, height, overlayOpacity, pullTranslateY, resetVerticalPull]
  );

  const releasePage = (target: number) => {
    'worklet';
    stepTargetOnUI.value = target;
    targetRevisionOnUI.value += 1;
    if (pageMotion.value.phase === 'publishing') {
      scheduleOnRN(resumePaging, ringEpochOnUI.value);
    } else {
      settlePageOnUI(true);
    }
  };

  const followFinger = (origin: number, translationX: number) => {
    'worklet';
    const page = origin - translationX / Math.max(1, width);
    fingerPageOnUI.value = page;
    const center = windowCenterOnUI.value;
    const count = itemCountOnUI.value;
    const selected = activeIndexOnUI.value;
    const distance = page - center;
    if (origin !== selected && pageMotion.value.phase === 'idle' && Math.abs(distance) > 0.5) {
      const direction = distance > 0 ? 1 : -1;
      const nextCenter = center + direction;
      // Keep the confirmed page resident for a cancellation, pinch, or a change of direction.
      if (nextCenter >= 0 && nextCenter < count && Math.abs(nextCenter - selected) <= 1) {
        const stepId = nextStepIdOnUI.value + 1;
        nextStepIdOnUI.value = stepId;
        publishWindowOnUI(stepId, direction, 'prepare');
      }
    }
    ringTranslateX.value = dragOffset(page, windowCenterOnUI.value, count, width, pageMotion.value);
  };

  const singlePreviewTouch = (event: GestureTouchEvent) => {
    'worklet';
    const touch =
      event.numberOfTouches === 1 && !zoomGestureActive.value && Math.abs(activeZoomScale.value - 1) <= 0.001
        ? event.allTouches[0]
        : undefined;
    if (mountedOnUI.value && touch) return touch;
    const gesture = pan.value;
    pan.value = { phase: 'idle' };
    if (mountedOnUI.value && gesture.phase !== 'idle' && gesture.epoch === ringEpochOnUI.value) {
      if (gesture.phase === 'holding' || gesture.phase === 'horizontal') releasePage(activeIndexOnUI.value);
      if (gesture.phase === 'vertical') resetVerticalPull();
    }
    GestureStateManager.fail(event.handlerTag);
    return undefined;
  };

  const previewGesture = usePanGesture({
    manualActivation: true,
    maxPointers: 1,
    onTouchesDown: (event) => {
      'worklet';
      const touch = singlePreviewTouch(event);
      if (!touch || pan.value.phase !== 'idle') return;
      const holding = pageMotion.value.phase === 'settling';
      if (holding) {
        pageMotion.value = { phase: 'idle' };
        cancelAnimation(ringTranslateX);
      }
      const page = windowCenterOnUI.value - ringTranslateX.value / Math.max(1, width);
      pan.value = {
        phase: holding ? 'holding' : 'tracking',
        epoch: ringEpochOnUI.value,
        origin: unresistedPage(page, itemCountOnUI.value),
        startX: touch.absoluteX,
        startY: touch.absoluteY
      };
      if (onInteraction) scheduleOnRN(reportInteraction);
    },
    onTouchesMove: (event) => {
      'worklet';
      const touch = singlePreviewTouch(event);
      if (!touch) return;
      const gesture = pan.value;
      if (gesture.phase === 'idle' || gesture.epoch !== ringEpochOnUI.value) {
        GestureStateManager.fail(event.handlerTag);
        return;
      }
      if (gesture.phase !== 'holding' && gesture.phase !== 'tracking') return;
      const deltaX = touch.absoluteX - gesture.startX;
      const deltaY = touch.absoluteY - gesture.startY;
      if (Math.max(Math.abs(deltaX), Math.abs(deltaY)) < GESTURE_DIRECTION_LOCK_DISTANCE) return;
      if (Math.abs(deltaX) > Math.abs(deltaY)) {
        pan.value = { ...gesture, phase: 'horizontal' };
        followFinger(gesture.origin, deltaX);
      } else if (gesture.phase === 'holding' || pageMotion.value.phase === 'publishing') {
        GestureStateManager.fail(event.handlerTag);
        return;
      } else {
        pan.value = { phase: 'vertical', epoch: gesture.epoch };
      }
      GestureStateManager.activate(event.handlerTag);
    },
    onUpdate: (event) => {
      'worklet';
      const gesture = pan.value;
      if (!mountedOnUI.value || gesture.phase === 'idle' || gesture.epoch !== ringEpochOnUI.value) return;
      reportContinuousInteraction();
      if (gesture.phase === 'horizontal') {
        followFinger(gesture.origin, event.absoluteX - gesture.startX);
      } else if (gesture.phase === 'vertical') {
        handleVerticalPull({ released: false, translateY: event.translationY, velocityY: event.velocityY });
      }
    },
    onDeactivate: (event) => {
      'worklet';
      const gesture = pan.value;
      if (event.canceled || !mountedOnUI.value || gesture.phase === 'idle' || gesture.epoch !== ringEpochOnUI.value)
        return;
      pan.value = { phase: 'idle' };
      if (gesture.phase === 'horizontal') {
        releasePage(
          pageAtRelease(
            gesture.origin,
            {
              translationX: event.absoluteX - gesture.startX,
              translationY: event.absoluteY - gesture.startY,
              velocityX: event.velocityX,
              velocityY: event.velocityY
            },
            Math.max(1, width),
            itemCountOnUI.value
          )
        );
      } else if (gesture.phase === 'vertical') {
        handleVerticalPull({ released: true, translateY: event.translationY, velocityY: event.velocityY });
      }
    },
    onFinalize: () => {
      'worklet';
      const gesture = pan.value;
      pan.value = { phase: 'idle' };
      if (!mountedOnUI.value || gesture.phase === 'idle' || gesture.epoch !== ringEpochOnUI.value) return;
      if (gesture.phase === 'horizontal') {
        releasePage(activeIndexOnUI.value);
      } else if (gesture.phase === 'vertical') {
        resetVerticalPull();
      } else if (gesture.phase === 'holding' || stepTargetOnUI.value !== activeIndexOnUI.value) {
        settlePageOnUI(true);
      }
    }
  });

  const backgroundStyle = useAnimatedStyle(() => ({ opacity: overlayOpacity.value }), [overlayOpacity]);
  const previewPullStyle = useAnimatedStyle(
    () => ({
      transform: [{ translateY: pullTranslateY.value }]
    }),
    [pullTranslateY]
  );

  return {
    ring,
    activeZoom,
    isMounted,
    windowCenterOnUI,
    ringTranslateX,
    reportInteraction,
    handleAccessibilityAction,
    closePreview,
    previewGesture,
    backgroundStyle,
    previewPullStyle,
    zoom: {
      onRegisterZoom: registerZoom,
      onZoomClamped: handleZoomClamped,
      onZoomGestureSettled: handleZoomGestureSettled,
      onZoomGestureStart: handleZoomGestureStart,
      onZoomUpdate: handleZoomUpdate
    }
  };
}
