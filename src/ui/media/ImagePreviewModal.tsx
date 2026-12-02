import { ActivityIndicator } from 'react-native-paper';
import { recordUserInteraction } from '@/platform/network/userPresence';
import { isLinuxDoPacketCover } from '@/domain/forum/linuxDoPacket';
import { LinuxDoPacketCover } from '@/ui/content/LinuxDoPacketCover';
import type { DisplayedPacketCover } from '@/platform/media/linuxDoPacketDocument';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref
} from 'react';
import {
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type AccessibilityActionEvent,
  type ImageURISource
} from 'react-native';
import { Image as ExpoImage, type ImageLoadEventData } from 'expo-image';
import {
  GestureDetector,
  GestureHandlerRootView,
  GestureStateManager,
  type GestureTouchEvent,
  usePanGesture
} from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue
} from 'react-native-reanimated';
import { runOnUISync, scheduleOnRN } from 'react-native-worklets';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ResumableZoom, fitContainer, type ResumableZoomRefType } from 'react-native-zoom-toolkit';
import { X } from 'lucide-react-native';
import { imageRequestHeadersForUrl, imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import { type ImagePreviewItem, type ImagePreviewList } from '@/platform/media/imagePreviewCatalog';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { NavigationBackdropProvider, NavigationBackdropTarget, NavigationGlass } from '@/ui/navigation/NavigationGlass';
import {
  readerRadii,
  type ReaderStyleSettings,
  fontFamilyValue,
  type ReaderTheme,
  textSizeStyle
} from '@/ui/theme/tokens';
import {
  cachedCompatibleSvgArtifact,
  compatibleImageRequestIdentity,
  promoteCachedCompatibleSvgArtifact,
  recoverCompatibleSvgArtifact,
  refreshCompatibleSvgPoster,
  type CompatibleSvgArtifact
} from '@/platform/media/compatibleImageSources';
import { useForumMediaRequestContext } from '@/platform/media/mediaSessionEpoch';
import { forumMediaTargetClass, type ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import { markOriginalImageDisplayed, originalImageDisplayRevision } from '@/platform/media/originalImageLoading';
import {
  previewBitmapDecodeTarget,
  previewMaxScale,
  type PreviewBitmapDecodeTarget
} from '@/platform/media/previewBitmapBudget';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { diagnosticRef, type DiagnosticFields, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { useReadNetworkRuntimeGeneration } from '@/platform/network/readNetworkRuntime';
import { CompatibleSvgDocumentView } from '@/ui/content/CompatibleSvgDocumentView';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { PreviewPageLoadLayer } from './PreviewPageLoadLayer';
import { PreviewRegionImage, type PreviewRegionViewport } from './PreviewRegionImage';

const EMPTY_PREVIEW_ITEMS: ImagePreviewItem[] = [];
const IMAGE_LOAD_TIMEOUT_MS = 30_000;
const PAGE_SWIPE_DISTANCE_RATIO = 0.18;
const PAGE_SWIPE_VELOCITY = 800;
const PAGE_TRANSITION_DURATION_MS = 220;
const PULL_CLOSE_DISTANCE_RATIO = 0.25;
const PULL_CLOSE_VELOCITY = 1_200;
const GESTURE_DIRECTION_LOCK_DISTANCE = 12;
const SVG_IMAGE_URI_PATTERN = /(?:^data:image\/svg\+xml(?:[;,]|$)|\.svg(?:[?#&]|$))/i;

type PreviewStatus = 'failed' | 'loaded' | 'loading';
type PreviewImageState = {
  regionEligible: boolean;
  sourceIdentity: string;
};
type PreviewResolution = { height: number; width: number; svg?: boolean };
type PreviewRegionState = {
  scale: number;
  sourceIdentity: string;
  viewport: PreviewRegionViewport;
};
type PreviewImageLoadMetrics = {
  cacheType?: ImageLoadEventData['cacheType'];
  firstProgressAt?: number;
  loadedAt?: number;
  loadedBytes?: number;
  maxLoadedBytes?: number;
  sourceHeight?: number;
  sourceIdentity: string;
  sourceWidth?: number;
  startedAt: number;
  totalBytes?: number;
};

type PreviewLoadState =
  { phase: 'pending' } | { phase: 'recovering'; generation: number } | { phase: 'loaded' | 'failed' | 'retired' };
type PreviewPosterRefresh = { phase: 'idle' } | { phase: 'running' | 'finished'; sourceIdentity: string };

class PreviewLoadOwner {
  private state: PreviewLoadState = { phase: 'pending' };
  private listeners = new Set<() => void>();
  private poster: PreviewPosterRefresh = { phase: 'idle' };
  private generation = 0;
  private readonly identity: string;
  private nativeFailure = false;
  readonly loadMetricsRef: { current: PreviewImageLoadMetrics };
  readonly previewDiagnosticRef: { current: { fallback: boolean; trace: DiagnosticTrace } | null } = { current: null };
  readonly svgArtifactConsumer = new AbortController();

  constructor(
    readonly requestIdentity: string,
    sourceIdentity: string,
    startedAt = 0
  ) {
    this.identity = sourceIdentity;
    this.loadMetricsRef = { current: { sourceIdentity, startedAt } };
  }

  get sourceIdentity() {
    return this.state.phase === 'retired' ? '' : this.identity;
  }
  get settled() {
    return this.state.phase === 'loaded' || this.state.phase === 'failed' || this.state.phase === 'retired';
  }
  get nativeFailed() {
    return this.nativeFailure;
  }
  get requestGeneration() {
    return this.generation;
  }
  get recovering() {
    return this.state.phase === 'recovering';
  }

  getStatus = (): PreviewStatus =>
    this.state.phase === 'loaded' ? 'loaded' : this.state.phase === 'failed' ? 'failed' : 'loading';
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private commit(state: PreviewLoadState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  settle(outcome: 'loaded' | 'failed') {
    if (outcome === 'failed') this.nativeFailure = true;
    this.commit({ phase: outcome });
  }

  nativeError() {
    this.nativeFailure = true;
  }

  beginRecovery() {
    if (this.settled || this.recovering) return null;
    this.commit({ phase: 'recovering', generation: this.generation });
    return this.generation;
  }

  finishRecovery(generation: number) {
    if (this.state.phase === 'recovering' && this.state.generation === generation) this.commit({ phase: 'pending' });
  }

  invalidateRecovery() {
    this.generation += 1;
    if (this.state.phase === 'recovering') this.commit({ phase: 'pending' });
  }

  claimPosterRefresh(sourceIdentity: string) {
    if (this.poster.phase !== 'idle' && this.poster.sourceIdentity === sourceIdentity) {
      return this.poster.phase === 'running' ? 'busy' : 'already-attempted';
    }
    this.poster = { phase: 'running', sourceIdentity };
    return 'started';
  }

  finishPosterRefresh(sourceIdentity: string) {
    if (this.poster.phase === 'running' && this.poster.sourceIdentity === sourceIdentity)
      this.poster = { phase: 'finished', sourceIdentity };
  }

  reopenSettled() {
    if (!this.settled) return false;
    this.commit({ phase: 'pending' });
    return true;
  }

  dispose() {
    if (this.state.phase === 'retired') return;
    this.invalidateRecovery();
    this.svgArtifactConsumer.abort();
    this.commit({ phase: 'retired' });
  }
}

type ImagePreviewModalProps = {
  preview: ImagePreviewList | null;
  nodeSeekMediaUserAgent?: string;
  onClose: () => void;
  onSave?: (displayedCover?: DisplayedPacketCover) => void;
  onSelect: (index: number) => void;
  onVisibleImageChange?: (item: ImagePreviewItem | null) => void;
  onInteraction?: () => void;
};

type PreviewPageProps = {
  packetExportRef?: Ref<DisplayedPacketCover>;
  active: boolean;
  activeZoomed: boolean;
  animatedSvgZoomSuspended: boolean;
  decodeTarget: PreviewBitmapDecodeTarget;
  height: number;
  index: number;
  item: ImagePreviewItem;
  maxScale: number;
  mediaContext: ForumMediaRequestContext;
  nodeSeekUserAgent?: string;
  onRegisterZoom: (index: number, reference: ResumableZoomRefType | null) => void;
  onResolution: (requestIdentity: string, resolution: PreviewResolution) => void;
  onToggleChrome: () => void;
  onVisibleImageChange?: ImagePreviewModalProps['onVisibleImageChange'];
  onZoomClamped: (index: number, scale: number) => void;
  onZoomGestureSettled: (index: number, scale: number) => void;
  onZoomGestureStart: (index: number) => void;
  onZoomUpdate: (index: number, scale: number) => void;
  styles: ReturnType<typeof createStyles>;
  theme: ReaderTheme;
  width: number;
};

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

type PreviewRingSlot = {
  page: PreviewRingPage | null;
  role: PreviewRingRole;
  slot: number;
};

type PreviewRingState = {
  centerIndex: number;
  centerSlot: number;
  selectedIndex: number;
  slots: PreviewRingSlot[];
};

type PreviewRingTransition =
  | { phase: 'idle' }
  | { phase: 'animating'; stepId: number; zoomReset: boolean }
  | { phase: 'committing'; ring: PreviewRingState; stepId: number };

type PreviewPageMotion =
  | { phase: 'idle' }
  | { phase: 'settling'; stepId: number }
  | { phase: 'publishing'; stepId: number; direction: PreviewRingRole };

type PreviewPan =
  | { phase: 'idle' }
  | { phase: 'tracking' | 'holding'; epoch: number; startX: number; startY: number; origin: number }
  | { phase: 'horizontal'; epoch: number; startX: number; startY: number; origin: number }
  | { phase: 'vertical'; epoch: number };

function clampIndex(index: number, count: number) {
  'worklet';
  return Math.max(0, Math.min(index, Math.max(0, count - 1)));
}

function unresistedPage(page: number, count: number) {
  'worklet';
  const last = count - 1;
  if (page < 0) return page * 4;
  return page > last ? last + (page - last) * 4 : page;
}

function dragOffset(page: number, current: number, count: number, width: number, motion: PreviewPageMotion) {
  'worklet';
  const last = count - 1;
  const displayed = page < 0 ? page / 4 : page > last ? last + (page - last) / 4 : page;
  // Until React publishes the recycled slot it still contains the image from the other end.
  const recycling = motion.phase === 'publishing' ? motion.direction : 0;
  const firstVisible = recycling === -1 ? current : current === 0 ? -0.25 : current - 1;
  const lastVisible = recycling === 1 ? current : current === last ? last + 0.25 : current + 1;
  return (current - Math.max(firstVisible, Math.min(lastVisible, displayed))) * width;
}

function pageAtRelease(
  origin: number,
  {
    translationX,
    translationY,
    velocityX,
    velocityY
  }: { translationX: number; translationY: number; velocityX: number; velocityY: number },
  width: number,
  count: number
) {
  'worklet';
  const end = origin - translationX / width;
  let target = Math.round(end);
  if (Math.abs(translationX) > Math.abs(translationY)) {
    if (Math.abs(velocityX) >= PAGE_SWIPE_VELOCITY && Math.abs(velocityX) > Math.abs(velocityY)) {
      target = velocityX < 0 ? Math.ceil(end) : Math.floor(end);
    } else if (Math.abs(translationX) >= width * PAGE_SWIPE_DISTANCE_RATIO) {
      target =
        translationX < 0
          ? Math.floor(end + 1 - PAGE_SWIPE_DISTANCE_RATIO)
          : Math.ceil(end - 1 + PAGE_SWIPE_DISTANCE_RATIO);
    }
  }
  const grabbed = clampIndex(Math.round(origin), count);
  return clampIndex(Math.min(grabbed + 1, Math.max(grabbed - 1, target)), count);
}

/** Owns the JS ring and queued destination; UI-thread animation is a separate physical receipt. */
class PreviewRingController {
  private currentRing: PreviewRingState;
  private transition: PreviewRingTransition = { phase: 'idle' };
  private pendingExternalRebuild = false;
  private requestedIndex: number;
  private destination: number;
  private currentEpoch = 1;
  private active = true;
  private lastAppliedRevision = 0;
  private lastSettledStepId = 0;

  constructor(
    private items: readonly ImagePreviewItem[],
    index: number,
    private overrideIndex: number | undefined,
    private override: ImagePreviewItem | undefined,
    private open: boolean
  ) {
    this.currentRing = createPreviewRingState(items, index, overrideIndex, override);
    this.requestedIndex = this.currentRing.selectedIndex;
    this.destination = this.currentRing.selectedIndex;
  }

  get ring() {
    return this.currentRing;
  }
  get activeIndex() {
    return this.currentRing.selectedIndex;
  }
  get desiredIndex() {
    return this.destination;
  }
  get epoch() {
    return this.currentEpoch;
  }
  get itemCount() {
    return this.items.length;
  }
  get transitioning() {
    return this.transition.phase !== 'idle';
  }
  get needsRebuild() {
    return this.pendingExternalRebuild;
  }

  activate() {
    if (!this.active) {
      this.active = true;
      this.currentEpoch += 1;
      this.transition = { phase: 'idle' };
      this.pendingExternalRebuild = false;
      this.lastAppliedRevision = 0;
    }
    return this.currentEpoch;
  }

  deactivate() {
    this.active = false;
    this.currentEpoch += 1;
    this.transition = { phase: 'idle' };
    this.pendingExternalRebuild = false;
    this.lastAppliedRevision = 0;
    return this.currentEpoch;
  }

  isCurrentEpoch(epoch: number) {
    return this.active && epoch === this.currentEpoch;
  }

  commitPublished(ring: PreviewRingState) {
    if (this.transition.phase !== 'committing' || this.transition.ring !== ring) return null;
    const stepId = this.transition.stepId;
    this.transition = { phase: 'idle' };
    return { epoch: this.currentEpoch, stepId };
  }

  rebuild(index: number) {
    this.currentEpoch += 1;
    this.currentRing = createPreviewRingState(this.items, index, this.overrideIndex, this.override);
    this.transition = { phase: 'idle' };
    this.pendingExternalRebuild = false;
    this.destination = this.currentRing.selectedIndex;
    this.lastAppliedRevision = 0;
    return { count: this.items.length, epoch: this.currentEpoch, ring: this.currentRing };
  }

  observeCatalog(
    items: readonly ImagePreviewItem[],
    overrideIndex: number | undefined,
    override: ImagePreviewItem | undefined,
    open: boolean
  ) {
    const reopening = open && !this.open;
    const changed = this.items !== items || this.override !== override || this.overrideIndex !== overrideIndex;
    this.items = items;
    this.override = override;
    this.overrideIndex = overrideIndex;
    this.open = open;
    return { reopening, changed };
  }

  requestExternal(index: number, catalogChanged: boolean, reopening: boolean, pageIsBusy: () => boolean) {
    if (!reopening && !catalogChanged && this.requestedIndex === index) return 'unchanged';
    this.requestedIndex = index;
    this.destination = clampIndex(index, this.items.length);
    if (catalogChanged || reopening) {
      return 'rebuild';
    }
    if (this.transitioning || pageIsBusy()) {
      this.pendingExternalRebuild = true;
      return 'deferred';
    }
    return 'rebuild';
  }

  syncTarget(epoch: number, targetIndex: number, revision: number) {
    if (!this.isCurrentEpoch(epoch) || revision <= this.lastAppliedRevision) {
      return false;
    }
    this.lastAppliedRevision = revision;
    this.destination = clampIndex(targetIndex, this.items.length);
    this.pendingExternalRebuild = false;
    return true;
  }

  beginStep(epoch: number, stepId: number, targetIndex: number, revision: number, resetZoomNow: boolean) {
    if (!this.isCurrentEpoch(epoch) || stepId <= this.lastSettledStepId) {
      return false;
    }
    if (this.transition.phase !== 'idle' && this.transition.stepId >= stepId) {
      return false;
    }
    if (this.transition.phase === 'committing') {
      return false;
    }
    const zoomReset = this.transition.phase === 'animating' && this.transition.zoomReset;
    this.transition = { phase: 'animating', stepId, zoomReset: zoomReset || resetZoomNow };
    if (revision > this.lastAppliedRevision) {
      this.lastAppliedRevision = revision;
      if (!this.pendingExternalRebuild) this.destination = clampIndex(targetIndex, this.items.length);
    }
    return resetZoomNow && !zoomReset;
  }

  cancelStep(epoch: number, stepId: number, activeIndex: number, revision: number) {
    if (!this.isCurrentEpoch(epoch) || stepId <= this.lastSettledStepId) {
      return false;
    }
    if (this.transition.phase === 'committing') {
      return false;
    }
    if (this.transition.phase === 'animating' && this.transition.stepId > stepId) {
      return false;
    }
    this.lastSettledStepId = stepId;
    this.transition = { phase: 'idle' };
    if (!this.pendingExternalRebuild && revision > this.lastAppliedRevision) {
      this.lastAppliedRevision = revision;
      this.destination = clampIndex(activeIndex, this.items.length);
    }
    return true;
  }

  commitStep(
    epoch: number,
    stepId: number,
    kind: 'prepare' | 'select',
    direction: PreviewRingRole,
    targetIndex: number,
    targetSlot: number,
    recycleSlot: number
  ) {
    if (!this.isCurrentEpoch(epoch) || stepId <= this.lastSettledStepId) {
      return null;
    }
    if (this.transition.phase === 'committing') {
      return null;
    }
    if (this.transition.phase === 'animating' && this.transition.stepId > stepId) {
      return null;
    }
    const currentRing = this.currentRing;
    const target = currentRing.slots.find(({ slot }) => slot === targetSlot);
    if (target?.page?.index !== targetIndex || targetIndex !== currentRing.centerIndex + direction) {
      this.lastSettledStepId = stepId;
      this.transition = { phase: 'idle' };
      return { kind: 'rebuild' as const, index: currentRing.selectedIndex };
    }
    const recycledIndex = targetIndex + direction;
    const recycledItem = previewItemAtIndex(this.items, recycledIndex, this.overrideIndex, this.override);
    const nextSlots =
      direction === 0
        ? currentRing.slots
        : currentRing.slots.map((slot): PreviewRingSlot => {
            if (slot.slot === currentRing.centerSlot) return { ...slot, role: direction === 1 ? -1 : 1 };
            if (slot.slot === targetSlot) return { ...slot, role: 0 };
            if (slot.slot === recycleSlot)
              return {
                ...slot,
                page: recycledItem ? { index: recycledIndex, item: recycledItem } : null,
                role: direction
              };
            return slot;
          });
    const selectedIndex = kind === 'select' ? targetIndex : currentRing.selectedIndex;
    const selectionChanged = currentRing.selectedIndex !== selectedIndex;
    const shouldResetZoom = selectionChanged && !(this.transition.phase === 'animating' && this.transition.zoomReset);
    const nextRing = { centerIndex: targetIndex, centerSlot: targetSlot, selectedIndex, slots: nextSlots };
    const notifySelection = selectionChanged && !this.pendingExternalRebuild;
    if (notifySelection) this.requestedIndex = targetIndex;
    this.lastSettledStepId = stepId;
    this.currentRing = nextRing;
    this.transition = { phase: 'committing', ring: nextRing, stepId };
    return {
      kind: 'published' as const,
      leavingIndex: currentRing.selectedIndex,
      notifySelection,
      ring: nextRing,
      shouldResetZoom
    };
  }
}

const FULL_PREVIEW_VIEWPORT: PreviewRegionViewport = { height: 1, width: 1, x: 0, y: 0 };

function currentPreviewRegion(reference: ResumableZoomRefType | null): Omit<PreviewRegionState, 'sourceIdentity'> {
  const state = reference?.getState();
  const rect = reference?.getVisibleRect?.();
  const childWidth = state?.childSize?.width;
  const childHeight = state?.childSize?.height;
  const stateScale = state?.scale;
  const scale = typeof stateScale === 'number' && Number.isFinite(stateScale) && stateScale > 0 ? stateScale : 1;
  if (!rect || !childWidth || !childHeight) {
    return { scale, viewport: FULL_PREVIEW_VIEWPORT };
  }
  const x = clampUnit(rect.x / childWidth);
  const y = clampUnit(rect.y / childHeight);
  const right = clampUnit((rect.x + rect.width) / childWidth);
  const bottom = clampUnit((rect.y + rect.height) / childHeight);
  if (right <= x || bottom <= y) {
    return { scale, viewport: FULL_PREVIEW_VIEWPORT };
  }
  return { scale, viewport: { height: bottom - y, width: right - x, x, y } };
}

function clampUnit(value: number) {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

export function ImagePreviewModal(props: ImagePreviewModalProps) {
  const sessionContext = useForumMediaRequestContext(props.preview?.contentSource);
  const mediaContext = useMemo(
    () => (props.preview?.referrer ? { ...sessionContext, referrer: props.preview.referrer } : sessionContext),
    [props.preview?.referrer, sessionContext]
  );
  if (!props.preview?.items.length) return null;
  return <ImagePreviewModalContent key={mediaContext.sessionIdentity} {...props} mediaContext={mediaContext} />;
}

function ImagePreviewModalContent({
  preview,
  nodeSeekMediaUserAgent,
  mediaContext,
  onClose,
  onSave,
  onSelect,
  onVisibleImageChange,
  onInteraction
}: ImagePreviewModalProps & { mediaContext: ForumMediaRequestContext }) {
  const { styles, theme } = useReaderThemeStyles(createStyles);
  const { width, height, scale: windowScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const previewItems = preview?.items || EMPTY_PREVIEW_ITEMS;
  const itemOverride = preview?.itemOverride;
  const itemOverrideIndex = preview?.itemOverrideIndex;
  const previewCount = previewItems.length;
  const requestedIndex = clampIndex(preview?.index ?? 0, previewCount);
  const [previewRing] = useState(
    () => new PreviewRingController(previewItems, requestedIndex, itemOverrideIndex, itemOverride, Boolean(preview))
  );
  const [ring, setRing] = useState(() => previewRing.ring);
  const activeIndex = ring.selectedIndex;
  const [activeZoomed, setActiveZoomed] = useState(false);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [saving, setSaving] = useState(false);
  const savePending = useRef(false);
  const displayedPacket = useRef<DisplayedPacketCover>(null);
  const [animatedSvgZoomSuspended, setAnimatedSvgZoomSuspended] = useState(false);
  const [resolutions, setResolutions] = useState<Record<string, PreviewResolution>>({});
  const zoomRefs = useRef(new Map<number, ResumableZoomRefType>());
  const startRingStepRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  const overlayOpacity = useSharedValue(1);
  const pullTranslateY = useSharedValue(0);
  const closing = useSharedValue(false);
  const ringTranslateX = useSharedValue(0);
  const activeZoomScale = useSharedValue(1);
  const zoomGestureActive = useSharedValue(false);
  const lastInteractionAt = useSharedValue(0);
  const activeIndexOnUI = useSharedValue(requestedIndex);
  const windowCenterOnUI = useSharedValue(requestedIndex);
  const fingerPageOnUI = useSharedValue(requestedIndex);
  const stepTargetOnUI = useSharedValue(requestedIndex);
  const targetRevisionOnUI = useSharedValue(0);
  const itemCountOnUI = useSharedValue(previewCount);
  const ringEpochOnUI = useSharedValue(previewRing.epoch);
  const nextStepIdOnUI = useSharedValue(0);
  const mountedOnUI = useSharedValue(true);
  const pageMotion = useSharedValue<PreviewPageMotion>({ phase: 'idle' });
  const pan = useSharedValue<PreviewPan>({ phase: 'idle' });
  const slot0Role = useSharedValue<PreviewRingRole>(ring.slots.find(({ slot }) => slot === 0)?.role ?? 0);
  const slot1Role = useSharedValue<PreviewRingRole>(ring.slots.find(({ slot }) => slot === 1)?.role ?? 0);
  const slot2Role = useSharedValue<PreviewRingRole>(ring.slots.find(({ slot }) => slot === 2)?.role ?? 0);

  const setSlotRole = useCallback(
    (slot: number, role: PreviewRingRole) => {
      'worklet';
      if (slot === 0) {
        slot0Role.value = role;
      } else if (slot === 1) {
        slot1Role.value = role;
      } else {
        slot2Role.value = role;
      }
    },
    [slot0Role, slot1Role, slot2Role]
  );

  const pageIsBusy = useCallback(
    () =>
      runOnUISync(() => {
        'worklet';
        const gesture = pan.value.phase;
        return pageMotion.value.phase !== 'idle' || gesture === 'horizontal' || gesture === 'holding';
      }),
    [pageMotion, pan]
  );

  useLayoutEffect(() => {
    mountedRef.current = true;
    const epoch = previewRing.activate();
    const currentRing = previewRing.ring;
    const currentIndex = currentRing.selectedIndex;
    const centerIndex = currentRing.centerIndex;
    const roles = currentRing.slots.map(({ role }) => role);
    const count = previewRing.itemCount;
    const desired = previewRing.desiredIndex;
    runOnUISync(() => {
      'worklet';
      mountedOnUI.value = true;
      ringEpochOnUI.value = epoch;
      itemCountOnUI.value = count;
      activeIndexOnUI.value = currentIndex;
      windowCenterOnUI.value = centerIndex;
      fingerPageOnUI.value = currentIndex;
      roles.forEach((role, slot) => setSlotRole(slot, role));
      stepTargetOnUI.value = desired;
      targetRevisionOnUI.value = 0;
      pan.value = { phase: 'idle' };
      pageMotion.value = { phase: 'idle' };
      ringTranslateX.value = 0;
    });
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
  }, [
    activeIndexOnUI,
    windowCenterOnUI,
    fingerPageOnUI,
    itemCountOnUI,
    mountedOnUI,
    pageMotion,
    pan,
    previewRing,
    ringEpochOnUI,
    ringTranslateX,
    setSlotRole,
    stepTargetOnUI,
    targetRevisionOnUI
  ]);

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
      zoomRefs.current.get(previewRing.activeIndex)?.reset(false);
      const { count, epoch, ring: nextRing } = previewRing.rebuild(index);
      const nextSlot0Role = nextRing.slots.find(({ slot }) => slot === 0)?.role ?? 0;
      const nextSlot1Role = nextRing.slots.find(({ slot }) => slot === 1)?.role ?? 0;
      const nextSlot2Role = nextRing.slots.find(({ slot }) => slot === 2)?.role ?? 0;
      runOnUISync(() => {
        'worklet';
        ringEpochOnUI.value = epoch;
        itemCountOnUI.value = count;
        pageMotion.value = { phase: 'idle' };
        pan.value = { phase: 'idle' };
        targetRevisionOnUI.value = 0;
        stepTargetOnUI.value = nextRing.selectedIndex;
        slot0Role.value = nextSlot0Role;
        slot1Role.value = nextSlot1Role;
        slot2Role.value = nextSlot2Role;
        ringTranslateX.value = 0;
        pullTranslateY.value = 0;
        overlayOpacity.value = 1;
        activeZoomScale.value = 1;
        zoomGestureActive.value = false;
        activeIndexOnUI.value = nextRing.selectedIndex;
        windowCenterOnUI.value = nextRing.centerIndex;
      });
      setActiveZoomed(false);
      setAnimatedSvgZoomSuspended(false);
      setRing(nextRing);
    },
    [
      activeIndexOnUI,
      windowCenterOnUI,
      activeZoomScale,
      itemCountOnUI,
      overlayOpacity,
      pageMotion,
      pan,
      previewRing,
      pullTranslateY,
      ringEpochOnUI,
      ringTranslateX,
      slot0Role,
      slot1Role,
      slot2Role,
      stepTargetOnUI,
      targetRevisionOnUI,
      zoomGestureActive
    ]
  );

  useEffect(() => {
    const previewOpen = Boolean(preview && previewCount > 0);
    const { reopening, changed: catalogChanged } = previewRing.observeCatalog(
      previewItems,
      itemOverrideIndex,
      itemOverride,
      previewOpen
    );
    if (!previewOpen) {
      return;
    }
    if (reopening) {
      closing.value = false;
      overlayOpacity.value = 1;
      pullTranslateY.value = 0;
      setChromeVisible(true);
      setActiveZoomed(false);
      setAnimatedSvgZoomSuspended(false);
    }
    if (previewRing.requestExternal(requestedIndex, catalogChanged, reopening, pageIsBusy) === 'rebuild')
      rebuildRing(requestedIndex);
  }, [
    closing,
    overlayOpacity,
    pageIsBusy,
    preview,
    previewCount,
    previewItems,
    previewRing,
    itemOverride,
    itemOverrideIndex,
    pullTranslateY,
    rebuildRing,
    requestedIndex
  ]);

  const activeItem = previewItemAtIndex(previewItems, activeIndex, itemOverrideIndex, itemOverride);
  const activeRequestIdentity = activeItem ? previewResolutionIdentity(mediaContext, activeItem) : '';
  const activeResolution: PreviewResolution | null =
    resolutions[activeRequestIdentity] || activeItem?.displaySize || null;
  const zoomedSvg = Platform.OS === 'android' && activeZoomed && activeResolution?.svg === true;
  const decodeTarget = useMemo(
    () => previewBitmapDecodeTarget({ width, height }, windowScale),
    [height, width, windowScale]
  );
  const imagePreviewMaxScale = useMemo(() => {
    return previewMaxScale(activeResolution, { width, height }, windowScale);
  }, [activeResolution, height, width, windowScale]);

  const handleResolution = useCallback((requestIdentity: string, resolution: PreviewResolution) => {
    setResolutions((current) => {
      const previous = current[requestIdentity];
      if (
        previous?.width === resolution.width &&
        previous.height === resolution.height &&
        previous.svg === resolution.svg
      ) {
        return current;
      }
      return { ...current, [requestIdentity]: resolution };
    });
  }, []);

  const registerZoom = useCallback((index: number, reference: ResumableZoomRefType | null) => {
    if (reference) {
      zoomRefs.current.set(index, reference);
    } else {
      zoomRefs.current.delete(index);
    }
  }, []);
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
      reportInteraction();
      setAnimatedSvgZoomSuspended(true);
    },
    [previewRing, reportInteraction, zoomGestureActive]
  );
  const handleZoomGestureSettled = useCallback(
    (index: number, scale: number) => {
      if (previewRing.activeIndex !== index) return;
      if (zoomGestureActive.value) reportInteraction();
      zoomGestureActive.value = false;
      const zoomed = Math.abs(scale - 1) > 0.001;
      setActiveZoomed(zoomed);
      setAnimatedSvgZoomSuspended(zoomed);
    },
    [previewRing, reportInteraction, zoomGestureActive]
  );
  const handleZoomClamped = useCallback(
    (index: number, scale: number) => {
      if (previewRing.activeIndex !== index) return;
      activeZoomScale.value = scale;
      zoomGestureActive.value = false;
      const zoomed = Math.abs(scale - 1) > 0.001;
      setActiveZoomed(zoomed);
      setAnimatedSvgZoomSuspended(zoomed);
    },
    [activeZoomScale, previewRing, zoomGestureActive]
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
    (epoch: number, stepId: number, targetIndex: number, revision: number, resetZoomNow: boolean) => {
      if (!previewRing.beginStep(epoch, stepId, targetIndex, revision, resetZoomNow)) return;
      zoomRefs.current.get(previewRing.activeIndex)?.reset(false);
      activeZoomScale.value = 1;
      zoomGestureActive.value = false;
      setActiveZoomed(false);
      setAnimatedSvgZoomSuspended(false);
    },
    [activeZoomScale, previewRing, zoomGestureActive]
  );

  const cancelTransition = useCallback(
    (epoch: number, stepId: number, current: number, revision: number) => {
      if (!previewRing.cancelStep(epoch, stepId, current, revision)) return;
      if (previewRing.needsRebuild) rebuildRing(previewRing.desiredIndex);
      else startRingStepRef.current?.();
    },
    [previewRing, rebuildRing]
  );

  const commitRingStep = useCallback(
    (
      epoch: number,
      stepId: number,
      kind: 'prepare' | 'select',
      direction: PreviewRingRole,
      targetIndex: number,
      targetSlot: number,
      recycleSlot: number
    ) => {
      const committed = previewRing.commitStep(epoch, stepId, kind, direction, targetIndex, targetSlot, recycleSlot);
      if (!committed) return;
      if (committed.kind === 'rebuild') {
        rebuildRing(committed.index);
        return;
      }
      if (committed.shouldResetZoom) {
        zoomRefs.current.get(committed.leavingIndex)?.reset(false);
        activeZoomScale.value = 1;
        zoomGestureActive.value = false;
        setActiveZoomed(false);
        setAnimatedSvgZoomSuspended(false);
      }
      setRing(committed.ring);
      if (committed.notifySelection) onSelect(targetIndex);
    },
    [activeZoomScale, onSelect, previewRing, rebuildRing, zoomGestureActive]
  );

  const slotWithRole = useCallback(
    (role: PreviewRingRole) => {
      'worklet';
      if (slot0Role.value === role) return 0;
      if (itemCountOnUI.value >= 2 && slot1Role.value === role) return 1;
      return itemCountOnUI.value >= 3 && slot2Role.value === role ? 2 : -1;
    },
    [itemCountOnUI, slot0Role, slot1Role, slot2Role]
  );

  const publishWindowOnUI = useCallback(
    (stepId: number, direction: PreviewRingRole, kind: 'prepare' | 'select') => {
      'worklet';
      const target = windowCenterOnUI.value + direction;
      const targetSlot = slotWithRole(direction);
      const recycleSlot = direction !== 0 && itemCountOnUI.value >= 3 ? slotWithRole(direction === 1 ? -1 : 1) : -1;
      if (direction !== 0) {
        setSlotRole(slotWithRole(0), direction === 1 ? -1 : 1);
        setSlotRole(targetSlot, 0);
        if (recycleSlot >= 0) setSlotRole(recycleSlot, direction);
        windowCenterOnUI.value = target;
      }
      pageMotion.value = { phase: 'publishing', stepId, direction };
      if (kind === 'select') {
        activeIndexOnUI.value = target;
        ringTranslateX.value = 0;
      } else {
        // The slot positions change origin together; the images stay at the same screen coordinates.
        ringTranslateX.value += direction * width;
      }
      scheduleOnRN(commitRingStep, ringEpochOnUI.value, stepId, kind, direction, target, targetSlot, recycleSlot);
    },
    [
      activeIndexOnUI,
      commitRingStep,
      itemCountOnUI,
      pageMotion,
      ringEpochOnUI,
      ringTranslateX,
      setSlotRole,
      slotWithRole,
      width,
      windowCenterOnUI
    ]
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
        if (fromGesture) scheduleOnRN(markTransitionStarted, epoch, stepId, desired, revision, false);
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
          let settledRevision = revision;
          if (!finished && targetRevisionOnUI.value === revision) {
            settledRevision = revision + 1;
            targetRevisionOnUI.value = settledRevision;
            stepTargetOnUI.value = activeIndexOnUI.value;
          }
          scheduleOnRN(cancelTransition, epoch, stepId, activeIndexOnUI.value, settledRevision);
          return;
        }
        publishWindowOnUI(stepId, direction, 'select');
      });
      return selects ? { epoch, stepId, desired, revision } : null;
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
    if (started) markTransitionStarted(started.epoch, started.stepId, started.desired, started.revision, true);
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

  const syncQueuedStepTarget = useCallback(
    (epoch: number, nextTarget: number, revision: number) => {
      if (previewRing.syncTarget(epoch, nextTarget, revision)) startRingStep();
    },
    [previewRing, startRingStep]
  );

  const stepRelativeOnUI = useCallback(
    (direction: -1 | 1) => {
      const epoch = previewRing.epoch;
      const step = runOnUISync(() => {
        'worklet';
        if (!mountedOnUI.value || ringEpochOnUI.value !== epoch) return null;
        const nextTarget = clampIndex(stepTargetOnUI.value + direction, itemCountOnUI.value);
        stepTargetOnUI.value = nextTarget;
        const revision = targetRevisionOnUI.value + 1;
        targetRevisionOnUI.value = revision;
        return { nextTarget, revision };
      });
      if (step) syncQueuedStepTarget(epoch, step.nextTarget, step.revision);
    },
    [itemCountOnUI, mountedOnUI, previewRing, ringEpochOnUI, stepTargetOnUI, syncQueuedStepTarget, targetRevisionOnUI]
  );

  useEffect(() => {
    if (previewRing.transitioning) return;
    if (previewRing.needsRebuild) {
      if (!pageIsBusy()) rebuildRing(previewRing.desiredIndex);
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

  const handleSave = useCallback(async () => {
    if (!onSave || !mountedRef.current || savePending.current) {
      return;
    }
    savePending.current = true;
    setSaving(true);
    try {
      const packet = displayedPacket.current;
      if (packet && packet.cover === activeItem?.originalUri) await onSave(packet);
      else await onSave();
    } finally {
      savePending.current = false;
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }, [activeItem?.originalUri, onSave]);

  const closePreview = useCallback(() => {
    if (mountedRef.current) onClose();
  }, [onClose]);

  const handleVerticalPull = useCallback(
    ({ released, translateY, velocityY }: VerticalPullState) => {
      'worklet';
      const distance = Math.max(0, translateY);
      pullTranslateY.value = distance;
      overlayOpacity.value = Math.max(0.2, 1 - distance / Math.max(1, height * 0.5));
      if (!released) {
        return;
      }
      if (distance >= height * PULL_CLOSE_DISTANCE_RATIO || velocityY >= PULL_CLOSE_VELOCITY) {
        if (!closing.value) {
          closing.value = true;
          scheduleOnRN(closePreview);
        }
        return;
      }
      pullTranslateY.value = withTiming(0);
      overlayOpacity.value = withTiming(1);
    },
    [closePreview, closing, height, overlayOpacity, pullTranslateY]
  );

  const releasePage = (target: number) => {
    'worklet';
    stepTargetOnUI.value = target;
    const revision = targetRevisionOnUI.value + 1;
    targetRevisionOnUI.value = revision;
    if (pageMotion.value.phase === 'publishing') {
      scheduleOnRN(syncQueuedStepTarget, ringEpochOnUI.value, target, revision);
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
      if (gesture.phase === 'vertical') {
        pullTranslateY.value = withTiming(0);
        overlayOpacity.value = withTiming(1);
      }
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
        if (!closing.value && stepTargetOnUI.value !== activeIndexOnUI.value) settlePageOnUI(true);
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
        pullTranslateY.value = withTiming(0);
        overlayOpacity.value = withTiming(1);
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

  if (!preview || previewCount === 0) {
    return null;
  }

  return (
    <Modal visible transparent animationType="none" onRequestClose={closePreview}>
      <NavigationBackdropProvider>
        <GestureHandlerRootView
          onTouchStart={recordUserInteraction}
          onTouchMove={recordUserInteraction}
          style={[styles.imagePreviewOverlay, componentStyles.transparentOverlay]}
        >
          <View style={StyleSheet.absoluteFill}>
            <NavigationBackdropTarget active={chromeVisible} testID="image-preview-glass-content">
              <Animated.View pointerEvents="none" style={[componentStyles.overlayBackground, backgroundStyle]} />
              <GestureDetector gesture={previewGesture}>
                <Animated.View style={[styles.imagePreviewScroll, previewPullStyle]}>
                  <View testID="image-preview-ring" style={componentStyles.ringViewport}>
                    {ring.slots.map(({ page, slot }) => {
                      const selected = page?.index === activeIndex;
                      const role = slot === 0 ? slot0Role : slot === 1 ? slot1Role : slot2Role;
                      return (
                        <PreviewRingSlotView
                          key={`preview-physical-slot-${slot}`}
                          role={role}
                          selected={selected}
                          slot={slot}
                          translateX={ringTranslateX}
                          width={width}
                        >
                          {page ? (
                            <PreviewPage
                              packetExportRef={selected ? displayedPacket : undefined}
                              active={selected}
                              activeZoomed={selected && activeZoomed}
                              animatedSvgZoomSuspended={selected && animatedSvgZoomSuspended}
                              decodeTarget={decodeTarget}
                              height={height}
                              index={page.index}
                              item={page.item}
                              maxScale={imagePreviewMaxScale}
                              mediaContext={mediaContext}
                              nodeSeekUserAgent={nodeSeekMediaUserAgent}
                              onRegisterZoom={registerZoom}
                              onResolution={handleResolution}
                              onToggleChrome={() => {
                                reportInteraction();
                                setChromeVisible((current) => !current);
                              }}
                              onVisibleImageChange={onVisibleImageChange}
                              onZoomClamped={handleZoomClamped}
                              onZoomGestureSettled={handleZoomGestureSettled}
                              onZoomGestureStart={handleZoomGestureStart}
                              onZoomUpdate={handleZoomUpdate}
                              styles={styles}
                              theme={theme}
                              width={width}
                            />
                          ) : null}
                        </PreviewRingSlotView>
                      );
                    })}
                  </View>
                </Animated.View>
              </GestureDetector>
            </NavigationBackdropTarget>
          </View>
          <View
            accessible
            accessibilityActions={[
              { name: 'decrement', label: '上一张图片' },
              { name: 'increment', label: '下一张图片' }
            ]}
            accessibilityLabel={`图片预览，第 ${activeIndex + 1} 张，共 ${previewCount} 张`}
            accessibilityRole="adjustable"
            accessibilityValue={{
              min: 1,
              max: previewCount,
              now: activeIndex + 1,
              text: [activeItem?.alt, `第 ${activeIndex + 1} 张，共 ${previewCount} 张`].filter(Boolean).join('，')
            }}
            pointerEvents="none"
            style={componentStyles.accessibilityPager}
            onAccessibilityAction={handleAccessibilityAction}
          />
          {chromeVisible ? (
            <>
              <View pointerEvents="box-none" style={[styles.imagePreviewTopBar, { top: Math.max(insets.top, 12) }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="关闭图片预览"
                  style={styles.imagePreviewClose}
                  onPress={closePreview}
                >
                  <NavigationGlass sampleBackdrop={!zoomedSvg} variant="media" />
                  <X size={22} color={theme.onOverlay} strokeWidth={1.8} />
                </Pressable>
                <View style={styles.imagePreviewCounter}>
                  <NavigationGlass sampleBackdrop={!zoomedSvg} variant="media" />
                  <Text accessibilityLiveRegion="polite" style={styles.imagePreviewCount}>
                    {activeIndex + 1}/{previewCount}
                  </Text>
                </View>
                <View style={componentStyles.chromeSpacer} />
              </View>
              {onSave ? (
                <View
                  pointerEvents="box-none"
                  style={[componentStyles.bottomBar, { bottom: Math.max(insets.bottom, 16) }]}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="保存图片"
                    accessibilityState={{ busy: saving, disabled: saving }}
                    disabled={saving}
                    style={[styles.imagePreviewTextButton, saving && componentStyles.disabledButton]}
                    onPress={() => {
                      void handleSave();
                    }}
                  >
                    <NavigationGlass sampleBackdrop={!zoomedSvg} variant="media" />
                    <Text style={styles.imagePreviewButtonText}>{saving ? '保存中…' : '保存'}</Text>
                  </Pressable>
                </View>
              ) : null}
            </>
          ) : null}
        </GestureHandlerRootView>
      </NavigationBackdropProvider>
    </Modal>
  );
}

function PreviewRingSlotView({
  children,
  role,
  selected,
  slot,
  translateX,
  width
}: {
  children: ReactNode;
  role: SharedValue<PreviewRingRole>;
  selected: boolean;
  slot: number;
  translateX: SharedValue<number>;
  width: number;
}) {
  const positionStyle = useAnimatedStyle(
    () => ({ transform: [{ translateX: role.value * width + translateX.value }] }),
    [role, translateX, width]
  );
  return (
    <Animated.View
      collapsable={false}
      pointerEvents={selected ? 'auto' : 'none'}
      testID={`preview-physical-slot-${slot}`}
      style={[componentStyles.ringSlot, positionStyle]}
    >
      {children}
    </Animated.View>
  );
}

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const fontFamily = fontFamilyValue(settings.uiFontFamily);
  return StyleSheet.create({
    imagePreviewOverlay: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: '#000000'
    },
    imagePreviewTopBar: {
      position: 'absolute',
      top: 10,
      right: 14,
      left: 14,
      zIndex: 2,
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between'
    },
    imagePreviewCount: { color: theme.onOverlay, fontFamily, ...textSizeStyle(13), fontWeight: '600' },
    imagePreviewCounter: {
      minHeight: 36,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 12,
      borderRadius: readerRadii.control,
      overflow: 'hidden',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: 'rgba(255, 255, 255, 0.18)'
    },
    imagePreviewTextButton: {
      alignItems: 'center',
      justifyContent: 'center',
      minWidth: 58,
      minHeight: 44,
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: readerRadii.control,
      overflow: 'hidden',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: 'rgba(255, 255, 255, 0.18)'
    },
    imagePreviewButtonText: { color: theme.onOverlay, fontFamily, ...textSizeStyle(13), fontWeight: '700' },
    imagePreviewClose: {
      alignItems: 'center',
      justifyContent: 'center',
      width: 44,
      height: 44,
      borderRadius: readerRadii.pill,
      overflow: 'hidden',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: 'rgba(255, 255, 255, 0.18)'
    },
    imagePreviewScroll: { flex: 1, width: '100%' },
    imagePreviewState: {
      position: 'absolute',
      alignSelf: 'center',
      top: '46%',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      borderRadius: readerRadii.surface,
      backgroundColor: 'rgba(0, 0, 0, 0.58)',
      paddingHorizontal: 14,
      paddingVertical: 11
    },
    imagePreviewStateText: { color: theme.onOverlay, fontFamily, ...textSizeStyle(13), fontWeight: '600' }
  });
}

function PreviewPage({
  packetExportRef,
  active,
  activeZoomed,
  animatedSvgZoomSuspended,
  decodeTarget,
  height,
  index,
  item,
  maxScale,
  mediaContext,
  nodeSeekUserAgent,
  onRegisterZoom,
  onResolution,
  onToggleChrome,
  onVisibleImageChange,
  onZoomClamped,
  onZoomGestureSettled,
  onZoomGestureStart,
  onZoomUpdate,
  styles,
  theme,
  width
}: PreviewPageProps) {
  const runtimeGeneration = useReadNetworkRuntimeGeneration(mediaContext.contentSource);
  const originalSource = useMemo(
    () =>
      imageSourceFromUrl(item.originalUri, {
        mediaContext,
        nodeSeekUserAgent,
        referrerPolicy: item.referrerPolicy
      }) as ImageURISource & { cacheKey?: string },
    [item.originalUri, item.referrerPolicy, mediaContext, nodeSeekUserAgent]
  );
  const displaySource = useMemo(
    () =>
      imageSourceFromUrl(item.displayUri, {
        mediaContext,
        nodeSeekUserAgent,
        referrerPolicy: item.referrerPolicy
      }) as ImageURISource,
    [item.displayUri, item.referrerPolicy, mediaContext, nodeSeekUserAgent]
  );
  const displayedBeforeMount = useMemo(() => originalImageDisplayRevision(originalSource) > 0, [originalSource]);
  const requestIdentity = compatibleImageRequestIdentity(originalSource);
  const resolutionIdentity = previewResolutionIdentity(mediaContext, item);
  const [retryState, setRetryState] = useState({ requestIdentity, version: 0 });
  const retryVersion = retryState.requestIdentity === requestIdentity ? retryState.version : 0;
  const progressDeadline = useRef(0);
  const [resolutionState, setResolutionState] = useState<{
    requestIdentity: string;
    value: PreviewResolution | null;
  }>({ requestIdentity, value: item.displaySize || null });
  const resolution =
    resolutionState.requestIdentity === requestIdentity ? resolutionState.value : item.displaySize || null;
  const setResolution = useCallback(
    (value: PreviewResolution) => setResolutionState({ requestIdentity, value }),
    [requestIdentity]
  );
  const [compatibleSvgArtifactState, setCompatibleSvgArtifactState] = useState<{
    requestIdentity: string;
    value: CompatibleSvgArtifact | null;
  }>({ requestIdentity, value: null });
  const compatibleSvgArtifact =
    compatibleSvgArtifactState.requestIdentity === requestIdentity ? compatibleSvgArtifactState.value : null;
  const setCompatibleSvgArtifact = useCallback(
    (value: CompatibleSvgArtifact) => setCompatibleSvgArtifactState({ requestIdentity, value }),
    [requestIdentity]
  );
  const zoomRef = useRef<ResumableZoomRefType>(null);
  const mountedRef = useRef(true);
  const activeRef = useRef(active);
  const sourceIdentity = `${requestIdentity}\u0000${retryVersion}`;
  const [logicalLoadOwner, setLogicalLoadOwner] = useState(() => new PreviewLoadOwner(requestIdentity, sourceIdentity));
  if (logicalLoadOwner.requestIdentity !== requestIdentity) {
    setLogicalLoadOwner(new PreviewLoadOwner(requestIdentity, sourceIdentity));
  }
  const { loadMetricsRef, previewDiagnosticRef, svgArtifactConsumer } = logicalLoadOwner;
  useLayoutEffect(() => {
    if (!loadMetricsRef.current.startedAt) loadMetricsRef.current.startedAt = Date.now();
  }, [loadMetricsRef]);
  const loadStatus = useSyncExternalStore(
    logicalLoadOwner.subscribe,
    logicalLoadOwner.getStatus,
    logicalLoadOwner.getStatus
  );
  const cachedArtifact = useMemo(() => cachedCompatibleSvgArtifact(originalSource), [originalSource]);
  useEffect(() => {
    if (cachedArtifact) {
      promoteCachedCompatibleSvgArtifact(requestIdentity);
    }
  }, [cachedArtifact, requestIdentity]);
  const knownArtifact =
    compatibleSvgArtifact?.requestIdentity === requestIdentity ? compatibleSvgArtifact : cachedArtifact;
  const activeArtifact = active ? knownArtifact : null;
  const activeAnimatedArtifact = activeArtifact?.animated ? activeArtifact : null;
  const svgViewIdentity = activeAnimatedArtifact
    ? `${sourceIdentity}\u0000${activeAnimatedArtifact.requestIdentity}`
    : '';
  const [svgPresentation, setSvgPresentation] = useState({
    exitedViewIdentity: '',
    posterIdentity: '',
    viewIdentity: ''
  });
  const readySvgViewIdentity = svgPresentation.viewIdentity;
  const displayedSvgPosterIdentity = svgPresentation.posterIdentity;
  const exitedSvgViewIdentity = svgPresentation.exitedViewIdentity;
  const displayedSvgPosterRef = useRef('');
  const unavailableSvgPosterRef = useRef('');
  const svgPosterIdentity = activeAnimatedArtifact
    ? `${svgViewIdentity}\u0000${activeAnimatedArtifact.posterRevision}`
    : '';
  const animatedSvgPosterReady = Boolean(svgPosterIdentity) && displayedSvgPosterIdentity === svgPosterIdentity;
  const animatedSvgRendererExited = Boolean(svgViewIdentity) && exitedSvgViewIdentity === svgViewIdentity;
  const currentAnimatedPoster = useCommittedRef({
    identity: svgPosterIdentity,
    rendererExited: animatedSvgRendererExited
  });
  const [imageState, setImageState] = useState<PreviewImageState>({
    regionEligible: false,
    sourceIdentity
  });
  const [cachedOriginalState, setCachedOriginalState] = useState<{
    filePath: string | null;
    sourceIdentity: string;
  }>({ filePath: null, sourceIdentity });
  const [regionState, setRegionState] = useState<PreviewRegionState>({
    scale: 1,
    sourceIdentity,
    viewport: FULL_PREVIEW_VIEWPORT
  });
  const [regionSuspended, setRegionSuspended] = useState(false);
  const status = logicalLoadOwner.sourceIdentity === sourceIdentity ? loadStatus : 'loading';
  useLayoutEffect(() => {
    if (!active) return;
    onVisibleImageChange?.(status === 'loaded' ? item : null);
    return () => onVisibleImageChange?.(null);
  }, [active, item, onVisibleImageChange, status]);
  const regionEligible = imageState.sourceIdentity === sourceIdentity && imageState.regionEligible;
  const suppressLoadingOverlay =
    displayedBeforeMount && !knownArtifact && !logicalLoadOwner.nativeFailed && retryVersion === 0;
  const setCurrentRegionEligibility = useCallback(
    (eligible: boolean) => {
      setImageState({
        regionEligible: eligible,
        sourceIdentity
      });
    },
    [sourceIdentity]
  );
  const attachZoomRef = useCallback(
    (reference: ResumableZoomRefType | null) => {
      zoomRef.current = reference;
      onRegisterZoom(index, reference);
    },
    [index, onRegisterZoom]
  );
  const syncPreviewRegion = useCallback(() => {
    setRegionState({ sourceIdentity, ...currentPreviewRegion(zoomRef.current) });
  }, [sourceIdentity]);
  const startZoomGesture = useCallback(() => {
    setRegionSuspended(true);
    onZoomGestureStart(index);
  }, [index, onZoomGestureStart]);
  const settleZoomGesture = useCallback(() => {
    const nextRegion = currentPreviewRegion(zoomRef.current);
    setRegionState({ sourceIdentity, ...nextRegion });
    setRegionSuspended(false);
    onZoomGestureSettled(index, nextRegion.scale);
  }, [index, onZoomGestureSettled, sourceIdentity]);

  const finishActiveDiagnostic = useCallback(
    (
      outcome: 'failure' | 'stale' | 'success',
      fallback: boolean,
      terminalReason: NonNullable<DiagnosticFields['terminalReason']>,
      fields: DiagnosticFields = {},
      finishedAt = Date.now()
    ) => {
      const diagnostic = previewDiagnosticRef.current;
      if (!diagnostic) {
        return;
      }
      finishDiagnosticTrace(
        diagnostic.trace,
        outcome,
        {
          ...fields,
          fallback: fallback || diagnostic.fallback ? 'svg' : 'none',
          terminalReason
        },
        finishedAt
      );
      previewDiagnosticRef.current = null;
    },
    [previewDiagnosticRef]
  );

  const currentDiagnostic = useCallback(
    (fallback = false) => {
      if (!activeRef.current) {
        return null;
      }
      if (!previewDiagnosticRef.current) {
        previewDiagnosticRef.current = {
          fallback,
          trace: beginDiagnosticTrace(
            'media',
            'load',
            {
              candidateKind: 'lightbox',
              mediaClass: forumMediaTargetClass(item.originalUri, mediaContext.contentSource),
              mediaRef: diagnosticRef('media', item.originalUri),
              mediaRole: 'preview-active',
              source: mediaContext.contentSource || 'unknown',
              surface: 'preview'
            },
            loadMetricsRef.current.startedAt
          )
        };
      } else if (fallback) {
        previewDiagnosticRef.current.fallback = true;
      }
      return previewDiagnosticRef.current;
    },
    [item.originalUri, loadMetricsRef, mediaContext.contentSource, previewDiagnosticRef]
  );

  const settleLoaded = useCallback(
    (fallback: boolean) => {
      if (!mountedRef.current || logicalLoadOwner.sourceIdentity !== sourceIdentity || logicalLoadOwner.settled) {
        return;
      }
      logicalLoadOwner.settle('loaded');
      if (activeRef.current) {
        const displayedAt = Date.now();
        finishActiveDiagnostic(
          'success',
          fallback,
          fallback ? 'fallback-loaded' : 'loaded',
          previewImageMetricFields(loadMetricsRef.current, displayedAt, true),
          displayedAt
        );
      }
      markOriginalImageDisplayed(originalSource);
    },
    [finishActiveDiagnostic, loadMetricsRef, originalSource, logicalLoadOwner, sourceIdentity]
  );

  const settleFailure = useCallback(
    (fallback: boolean, terminalReason: 'fallback-error' | 'native-error' | 'timeout') => {
      if (!mountedRef.current || logicalLoadOwner.sourceIdentity !== sourceIdentity) {
        return;
      }
      logicalLoadOwner.settle('failed');
      if (activeRef.current) {
        finishActiveDiagnostic('failure', fallback, terminalReason, previewImageMetricFields(loadMetricsRef.current));
      }
    },
    [finishActiveDiagnostic, loadMetricsRef, logicalLoadOwner, sourceIdentity]
  );

  const waitForSvgPoster = useCallback(() => {
    if (logicalLoadOwner.reopenSettled()) {
      loadMetricsRef.current = { sourceIdentity, startedAt: Date.now() };
    }
    currentDiagnostic(true);
  }, [currentDiagnostic, loadMetricsRef, logicalLoadOwner, sourceIdentity]);

  useEffect(() => {
    if (animatedSvgRendererExited && animatedSvgPosterReady) settleLoaded(true);
  }, [animatedSvgPosterReady, animatedSvgRendererExited, settleLoaded]);

  const recoverSvgArtifact = useCallback(
    async (diagnosticSource = originalSource) => {
      if (
        !mountedRef.current ||
        !activeRef.current ||
        logicalLoadOwner.sourceIdentity !== sourceIdentity ||
        logicalLoadOwner.settled ||
        logicalLoadOwner.recovering
      ) {
        return;
      }
      const generation = logicalLoadOwner.beginRecovery();
      if (generation === null) return;
      currentDiagnostic(true);
      try {
        const artifact = await recoverCompatibleSvgArtifact(diagnosticSource, {
          signal: svgArtifactConsumer.signal
        });
        if (
          !mountedRef.current ||
          !activeRef.current ||
          logicalLoadOwner.sourceIdentity !== sourceIdentity ||
          logicalLoadOwner.settled ||
          generation !== logicalLoadOwner.requestGeneration
        ) {
          return;
        }
        logicalLoadOwner.finishRecovery(generation);
        if (!artifact) {
          settleFailure(true, 'native-error');
          return;
        }
        setCompatibleSvgArtifact(artifact);
        setResolution(artifact.dimensions);
        loadMetricsRef.current = {
          ...loadMetricsRef.current,
          loadedAt: Date.now(),
          sourceHeight: artifact.dimensions.height,
          sourceWidth: artifact.dimensions.width
        };
        onResolution(resolutionIdentity, artifact.dimensions);
      } catch {
        if (generation === logicalLoadOwner.requestGeneration) {
          settleFailure(true, 'fallback-error');
        }
      }
    },
    [
      currentDiagnostic,
      loadMetricsRef,
      onResolution,
      originalSource,
      logicalLoadOwner,
      resolutionIdentity,
      setCompatibleSvgArtifact,
      setResolution,
      settleFailure,
      sourceIdentity,
      svgArtifactConsumer
    ]
  );

  const refreshSvgPoster = useCallback(
    async (artifact: CompatibleSvgArtifact, terminalOnFailure: boolean) => {
      if (!mountedRef.current || !activeRef.current || logicalLoadOwner.sourceIdentity !== sourceIdentity) {
        return;
      }
      const posterIdentity = artifact.animated ? currentAnimatedPoster.current.identity : '';
      const rejectPoster = () => {
        if (logicalLoadOwner.sourceIdentity !== sourceIdentity) return;
        if (posterIdentity) {
          if (currentAnimatedPoster.current.identity !== posterIdentity) return;
          unavailableSvgPosterRef.current = posterIdentity;
        }
        if (terminalOnFailure || currentAnimatedPoster.current.rendererExited) {
          settleFailure(true, 'fallback-error');
        }
      };
      const refresh = logicalLoadOwner.claimPosterRefresh(sourceIdentity);
      if (refresh === 'busy') return;
      if (refresh === 'already-attempted') {
        rejectPoster();
        return;
      }
      if (terminalOnFailure || !logicalLoadOwner.settled) waitForSvgPoster();
      try {
        const refreshed = await refreshCompatibleSvgPoster(artifact, {
          signal: svgArtifactConsumer.signal
        });
        if (!mountedRef.current || logicalLoadOwner.sourceIdentity !== sourceIdentity) {
          return;
        }
        setCompatibleSvgArtifact(refreshed);
        setResolution(refreshed.dimensions);
        onResolution(resolutionIdentity, refreshed.dimensions);
      } catch {
        rejectPoster();
      } finally {
        logicalLoadOwner.finishPosterRefresh(sourceIdentity);
      }
    },
    [
      currentAnimatedPoster,
      onResolution,
      logicalLoadOwner,
      resolutionIdentity,
      setCompatibleSvgArtifact,
      setResolution,
      settleFailure,
      sourceIdentity,
      svgArtifactConsumer,
      waitForSvgPoster
    ]
  );

  useLayoutEffect(() => {
    activeRef.current = active;
  }, [active]);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    if (svgArtifactConsumer.signal.aborted) {
      setLogicalLoadOwner(new PreviewLoadOwner(requestIdentity, sourceIdentity, loadMetricsRef.current.startedAt));
      return;
    }
    return () => {
      logicalLoadOwner.dispose();
      finishActiveDiagnostic('stale', false, 'stale', previewImageMetricFields(loadMetricsRef.current));
    };
  }, [finishActiveDiagnostic, loadMetricsRef, logicalLoadOwner, requestIdentity, sourceIdentity, svgArtifactConsumer]);

  useEffect(() => {
    if (!activeArtifact) {
      return;
    }
    setResolution(activeArtifact.dimensions);
    onResolution(resolutionIdentity, activeArtifact.dimensions);
  }, [activeArtifact, onResolution, resolutionIdentity, setResolution]);

  useEffect(() => {
    if (!active) {
      displayedSvgPosterRef.current = '';
      setSvgPresentation({ exitedViewIdentity: '', posterIdentity: '', viewIdentity: '' });
      logicalLoadOwner.invalidateRecovery();
      finishActiveDiagnostic('stale', false, 'stale', previewImageMetricFields(loadMetricsRef.current));
      return;
    }
    if (!logicalLoadOwner.settled) {
      if (!previewDiagnosticRef.current) {
        loadMetricsRef.current = {
          sourceIdentity,
          startedAt: Date.now()
        };
      }
      currentDiagnostic(false);
    }
    if (logicalLoadOwner.nativeFailed && !logicalLoadOwner.settled) {
      void recoverSvgArtifact();
    }
  }, [
    active,
    currentDiagnostic,
    finishActiveDiagnostic,
    loadMetricsRef,
    logicalLoadOwner,
    previewDiagnosticRef,
    recoverSvgArtifact,
    sourceIdentity
  ]);

  useEffect(() => {
    if (!active || logicalLoadOwner.settled || status !== 'loading') {
      return undefined;
    }
    progressDeadline.current = Date.now() + IMAGE_LOAD_TIMEOUT_MS;
    const checkProgress = () => {
      if (!activeRef.current) return;
      const remaining = progressDeadline.current - Date.now();
      if (remaining > 0) timeout = setTimeout(checkProgress, remaining);
      else settleFailure(false, 'timeout');
    };
    let timeout = setTimeout(checkProgress, IMAGE_LOAD_TIMEOUT_MS);
    return () => clearTimeout(timeout);
  }, [active, retryVersion, settleFailure, logicalLoadOwner, status]);

  useEffect(() => {
    if (!active) {
      setRegionSuspended(false);
      setRegionState({ scale: 1, sourceIdentity, viewport: FULL_PREVIEW_VIEWPORT });
      return undefined;
    }
    if (status !== 'loaded' || knownArtifact || !regionEligible || isLinuxDoPacketCover(originalSource.uri || '')) {
      return undefined;
    }
    const cacheKey = originalSource.cacheKey || originalSource.uri;
    if (!cacheKey) {
      return undefined;
    }
    let cancelled = false;
    void ExpoImage.getCachePathAsync(cacheKey)
      .then((filePath) => {
        if (
          cancelled ||
          !mountedRef.current ||
          !activeRef.current ||
          logicalLoadOwner.sourceIdentity !== sourceIdentity
        ) {
          return;
        }
        setCachedOriginalState({ filePath, sourceIdentity });
        if (filePath) {
          syncPreviewRegion();
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    active,
    knownArtifact,
    originalSource,
    regionEligible,
    sourceIdentity,
    logicalLoadOwner,
    status,
    syncPreviewRegion
  ]);

  const imageSize = useMemo(() => {
    const layoutResolution = knownArtifact?.dimensions || resolution || item.displaySize;
    if (!layoutResolution?.width || !layoutResolution.height) {
      return { width, height };
    }
    return fitContainer(layoutResolution.width / layoutResolution.height, { width, height });
  }, [height, item.displaySize, knownArtifact?.dimensions, resolution, width]);
  const cachedOriginalPath =
    cachedOriginalState.sourceIdentity === sourceIdentity ? cachedOriginalState.filePath : null;
  const currentRegion =
    regionState.sourceIdentity === sourceIdentity
      ? regionState
      : { scale: 1, sourceIdentity, viewport: FULL_PREVIEW_VIEWPORT };

  const retry = useCallback(() => {
    if (!activeRef.current) {
      return;
    }

    finishActiveDiagnostic('stale', false, 'stale', previewImageMetricFields(loadMetricsRef.current));
    const nextRetryVersion = retryVersion + 1;
    const nextSourceIdentity = `${requestIdentity}\u0000${nextRetryVersion}`;
    displayedSvgPosterRef.current = '';
    unavailableSvgPosterRef.current = '';
    setSvgPresentation({ exitedViewIdentity: '', posterIdentity: '', viewIdentity: '' });
    logicalLoadOwner.dispose();
    setLogicalLoadOwner(new PreviewLoadOwner(requestIdentity, nextSourceIdentity, Date.now()));
    setRetryState({ requestIdentity, version: nextRetryVersion });
  }, [finishActiveDiagnostic, loadMetricsRef, logicalLoadOwner, requestIdentity, retryVersion]);

  useEffect(() => {
    if (!active) {
      return;
    }
    const zoom = zoomRef.current;
    if (!zoom) {
      return;
    }
    const state = zoom.getState();
    if (typeof state.scale !== 'number' || !Number.isFinite(state.scale) || state.scale <= maxScale) {
      return;
    }
    zoom.setTransformState?.(
      {
        scale: maxScale,
        translateX: state.translateX,
        translateY: state.translateY
      },
      false
    );
    onZoomClamped(index, maxScale);
    setRegionSuspended(false);
    const clampedRegion = currentPreviewRegion(zoom);
    setRegionState({
      sourceIdentity,
      scale: Math.min(clampedRegion.scale, maxScale),
      viewport: clampedRegion.viewport
    });
  }, [active, index, maxScale, onZoomClamped, sourceIdentity]);
  const handledRuntimeGenerationRef = useRef({ generation: runtimeGeneration, requestIdentity });
  useEffect(() => {
    if (handledRuntimeGenerationRef.current.requestIdentity !== requestIdentity) {
      handledRuntimeGenerationRef.current = { generation: runtimeGeneration, requestIdentity };
      return;
    }
    if (runtimeGeneration <= handledRuntimeGenerationRef.current.generation) {
      return;
    }
    if (status === 'loaded') {
      handledRuntimeGenerationRef.current.generation = runtimeGeneration;
      return;
    }
    if (!active) {
      return;
    }
    handledRuntimeGenerationRef.current.generation = runtimeGeneration;
    retry();
  }, [active, requestIdentity, retry, runtimeGeneration, status]);

  return (
    <View testID={`preview-page-${index}`} style={componentStyles.page}>
      <ResumableZoom
        ref={attachZoomRef}
        extendGestures
        maxScale={maxScale}
        panEnabled={active && activeZoomed}
        pinchEnabled={active}
        style={componentStyles.page}
        tapsEnabled={active}
        onDoubleTapStart={startZoomGesture}
        onGestureEnd={settleZoomGesture}
        onPanStart={startZoomGesture}
        onPinchStart={startZoomGesture}
        onTap={onToggleChrome}
        onUpdate={(state) => {
          'worklet';
          onZoomUpdate(index, state.scale);
        }}
      >
        <View testID={`preview-zoom-content-${index}`} style={[componentStyles.previewPage, imageSize]}>
          {status !== 'failed' && mediaContext.contentSource === 'linuxdo' && isLinuxDoPacketCover(item.originalUri) ? (
            <LinuxDoPacketCover
              exportRef={packetExportRef}
              key={JSON.stringify([mediaContext.sessionIdentity, sourceIdentity, retryVersion])}
              cover={item.originalUri}
              dimensions={imageSize}
              settle={(outcome) =>
                outcome === 'displayed' ? settleLoaded(false) : settleFailure(false, 'native-error')
              }
            />
          ) : status !== 'failed' ? (
            <PreviewPageLoadLayer
              active={active}
              activeAnimatedArtifact={activeAnimatedArtifact}
              animatedSvgPosterReady={animatedSvgPosterReady}
              animatedSvgZoomSuspended={animatedSvgZoomSuspended}
              cacheSvgInHardwareLayer={!activeZoomed || regionSuspended}
              displaySource={displaySource}
              displayUri={item.displayUri}
              decodeTarget={decodeTarget}
              index={index}
              knownArtifact={knownArtifact}
              mediaSessionIdentity={mediaContext.sessionIdentity}
              originalUri={item.originalUri}
              originalSource={originalSource}
              readySvgViewIdentity={readySvgViewIdentity}
              retryVersion={retryVersion}
              sourceIdentity={sourceIdentity}
              svgViewIdentity={svgViewIdentity}
              showDisplayUnderlay={!knownArtifact && status !== 'loaded'}
              onAnimatedPosterDisplay={() => {
                if (
                  !mountedRef.current ||
                  !activeRef.current ||
                  logicalLoadOwner.sourceIdentity !== sourceIdentity ||
                  currentAnimatedPoster.current.identity !== svgPosterIdentity
                ) {
                  return;
                }
                displayedSvgPosterRef.current = svgPosterIdentity;
                if (unavailableSvgPosterRef.current === svgPosterIdentity) unavailableSvgPosterRef.current = '';
                setSvgPresentation((current) => ({ ...current, posterIdentity: svgPosterIdentity }));
              }}
              onAnimatedPosterError={() => {
                if (
                  !mountedRef.current ||
                  !activeRef.current ||
                  logicalLoadOwner.sourceIdentity !== sourceIdentity ||
                  currentAnimatedPoster.current.identity !== svgPosterIdentity
                ) {
                  return;
                }
                if (displayedSvgPosterRef.current === svgPosterIdentity) {
                  displayedSvgPosterRef.current = '';
                }
                setSvgPresentation((current) =>
                  current.posterIdentity === svgPosterIdentity ? { ...current, posterIdentity: '' } : current
                );
                void refreshSvgPoster(activeAnimatedArtifact!, animatedSvgRendererExited);
              }}
              onDisplay={() => settleLoaded(false)}
              onError={(diagnosticSource) => {
                if (!mountedRef.current || logicalLoadOwner.sourceIdentity !== sourceIdentity) {
                  return;
                }
                logicalLoadOwner.nativeError();
                if (activeRef.current) {
                  void recoverSvgArtifact(diagnosticSource);
                }
              }}
              onLoad={(event) => {
                const source = event.source;
                if (!mountedRef.current || logicalLoadOwner.sourceIdentity !== sourceIdentity) {
                  return;
                }
                setCurrentRegionEligibility(
                  source.isAnimated !== true &&
                    source.mediaType !== 'image/svg+xml' &&
                    !SVG_IMAGE_URI_PATTERN.test(item.originalUri.trim())
                );
                if (source.width > 0 && source.height > 0) {
                  const nextResolution = {
                    width: source.width,
                    height: source.height,
                    svg: source.mediaType === 'image/svg+xml' ? true : undefined
                  };
                  loadMetricsRef.current = {
                    ...loadMetricsRef.current,
                    cacheType: event.cacheType,
                    loadedAt: Date.now(),
                    sourceHeight: source.height,
                    sourceWidth: source.width
                  };
                  setResolution(nextResolution);
                  onResolution(resolutionIdentity, nextResolution);
                }
              }}
              onLoadStart={() => {
                if (
                  !mountedRef.current ||
                  logicalLoadOwner.sourceIdentity !== sourceIdentity ||
                  logicalLoadOwner.settled
                ) {
                  return;
                }
                if (!previewDiagnosticRef.current) {
                  loadMetricsRef.current = {
                    sourceIdentity,
                    startedAt: Date.now()
                  };
                }
                if (activeRef.current) {
                  currentDiagnostic(false);
                }
              }}
              onPosterDisplay={() => settleLoaded(true)}
              onPosterError={() => {
                if (activeRef.current) void refreshSvgPoster(knownArtifact!, true);
                else settleFailure(true, 'fallback-error');
              }}
              onProgress={(event) => {
                if (
                  !mountedRef.current ||
                  logicalLoadOwner.sourceIdentity !== sourceIdentity ||
                  logicalLoadOwner.settled
                ) {
                  return;
                }
                const loadedBytes = Number(event.loaded);
                const totalBytes = Number(event.total);
                const previousMaximum = loadMetricsRef.current.maxLoadedBytes ?? 0;
                const advanced = Number.isFinite(loadedBytes) && loadedBytes > previousMaximum;
                loadMetricsRef.current = {
                  ...loadMetricsRef.current,
                  maxLoadedBytes: advanced ? loadedBytes : previousMaximum,
                  ...(loadMetricsRef.current.firstProgressAt === undefined ? { firstProgressAt: Date.now() } : {}),
                  ...(Number.isFinite(loadedBytes) && loadedBytes >= 0 ? { loadedBytes } : {}),
                  ...(Number.isFinite(totalBytes) && totalBytes >= 0 ? { totalBytes } : {})
                };
                if (advanced) {
                  progressDeadline.current = Date.now() + IMAGE_LOAD_TIMEOUT_MS;
                }
              }}
            />
          ) : null}
          {active && status === 'loaded' && !knownArtifact && regionEligible && cachedOriginalPath ? (
            <PreviewRegionImage
              pointerEvents="none"
              filePath={cachedOriginalPath}
              scale={currentRegion.scale}
              style={StyleSheet.absoluteFill}
              suspended={regionSuspended}
              testID={`preview-region-${index}`}
              viewport={currentRegion.viewport}
              onSourceSize={(event) => {
                const nextResolution = event.nativeEvent;
                if (
                  !mountedRef.current ||
                  !activeRef.current ||
                  logicalLoadOwner.sourceIdentity !== sourceIdentity ||
                  nextResolution.width <= 0 ||
                  nextResolution.height <= 0
                ) {
                  return;
                }
                setResolution(nextResolution);
                onResolution(resolutionIdentity, nextResolution);
              }}
            />
          ) : null}
        </View>
      </ResumableZoom>
      {activeAnimatedArtifact && status !== 'failed' && !animatedSvgRendererExited ? (
        <View pointerEvents="none" style={componentStyles.documentOverlay}>
          <View style={[componentStyles.previewPage, imageSize]}>
            <CompatibleSvgDocumentView
              key={`${activeAnimatedArtifact.requestIdentity}:${retryVersion}`}
              artifact={activeAnimatedArtifact}
              style={[
                StyleSheet.absoluteFill,
                readySvgViewIdentity === svgViewIdentity && (!animatedSvgZoomSuspended || !animatedSvgPosterReady)
                  ? null
                  : componentStyles.hiddenMedia
              ]}
              onLoad={() => {
                if (!mountedRef.current || !activeRef.current || logicalLoadOwner.sourceIdentity !== sourceIdentity) {
                  return;
                }
                setSvgPresentation((current) => ({ ...current, viewIdentity: svgViewIdentity }));
                settleLoaded(true);
              }}
              onError={() => {
                if (!mountedRef.current || !activeRef.current || logicalLoadOwner.sourceIdentity !== sourceIdentity) {
                  return;
                }
                setSvgPresentation((current) => ({
                  ...current,
                  exitedViewIdentity: svgViewIdentity,
                  viewIdentity: ''
                }));
                settleFailure(true, 'fallback-error');
              }}
              onRenderProcessGone={() => {
                if (!mountedRef.current || !activeRef.current || logicalLoadOwner.sourceIdentity !== sourceIdentity) {
                  return;
                }
                setSvgPresentation((current) => ({
                  ...current,
                  exitedViewIdentity: svgViewIdentity,
                  viewIdentity: ''
                }));
                if (!activeAnimatedArtifact.posterSource.uri || unavailableSvgPosterRef.current === svgPosterIdentity) {
                  settleFailure(true, 'fallback-error');
                } else if (displayedSvgPosterRef.current !== svgPosterIdentity) {
                  waitForSvgPoster();
                }
              }}
            />
          </View>
        </View>
      ) : null}
      {active && status === 'loading' && !suppressLoadingOverlay ? (
        <View accessibilityLiveRegion="polite" pointerEvents="none" style={styles.imagePreviewState}>
          <ActivityIndicator color={theme.onOverlay} />
          <Text style={styles.imagePreviewStateText}>图片加载中...</Text>
        </View>
      ) : null}
      {active && status === 'failed' ? (
        <View accessibilityRole="alert" style={styles.imagePreviewState}>
          <Text style={styles.imagePreviewStateText}>图片加载失败</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重试加载图片"
            style={styles.imagePreviewTextButton}
            onPress={retry}
          >
            <Text style={styles.imagePreviewButtonText}>重试</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

function previewItemAtIndex(
  items: readonly ImagePreviewItem[],
  index: number,
  itemOverrideIndex?: number,
  itemOverride?: ImagePreviewItem
) {
  return itemOverrideIndex === index && itemOverride ? itemOverride : items[index];
}

function createPreviewRingState(
  items: readonly ImagePreviewItem[],
  activeIndex: number,
  itemOverrideIndex?: number,
  itemOverride?: ImagePreviewItem
): PreviewRingState {
  const clampedActiveIndex = clampIndex(activeIndex, items.length);
  if (items.length === 0) {
    return { selectedIndex: clampedActiveIndex, centerIndex: clampedActiveIndex, centerSlot: 0, slots: [] };
  }
  const activeSlot =
    items.length <= 2
      ? clampedActiveIndex
      : clampedActiveIndex === 0
        ? 0
        : clampedActiveIndex === items.length - 1
          ? 2
          : 1;
  const slots: PreviewRingSlot[] = Array.from({ length: Math.min(3, items.length) }, (_, slot) => ({
    page: null,
    role: 0,
    slot
  }));
  const assignedRoles = new Set<PreviewRingRole>();
  for (let role = -1 as PreviewRingRole; role <= 1; role += 1) {
    const index = clampedActiveIndex + role;
    const item = previewItemAtIndex(items, index, itemOverrideIndex, itemOverride);
    if (item) {
      const slot = activeSlot + role;
      slots[slot] = { page: { index, item }, role, slot };
      assignedRoles.add(role);
    }
  }
  const unassignedRole = ([-1, 1] as const).find((role) => !assignedRoles.has(role));
  if (unassignedRole !== undefined) {
    const emptySlot = slots.find(({ page }) => page === null);
    if (emptySlot) {
      emptySlot.role = unassignedRole;
    }
  }
  return { selectedIndex: clampedActiveIndex, centerIndex: clampedActiveIndex, centerSlot: activeSlot, slots };
}

function previewResolutionIdentity(mediaContext: ForumMediaRequestContext, item: ImagePreviewItem) {
  const referrer =
    imageRequestHeadersForUrl(item.originalUri, { mediaContext, referrerPolicy: item.referrerPolicy })?.Referer ||
    'none';
  return `${mediaContext.sessionIdentity}\u0000${item.originalUri}\u0000referrer:${referrer}`;
}

function previewImageMetricFields(
  metrics: PreviewImageLoadMetrics,
  finishedAt = Date.now(),
  includeDisplayTime = false
): DiagnosticFields {
  return {
    ...(metrics.cacheType ? { cacheType: metrics.cacheType } : {}),
    ...(metrics.firstProgressAt === undefined
      ? {}
      : { firstProgressMs: Math.max(0, metrics.firstProgressAt - metrics.startedAt) }),
    ...(metrics.loadedAt === undefined ? {} : { loadMs: Math.max(0, metrics.loadedAt - metrics.startedAt) }),
    ...(metrics.loadedBytes === undefined ? {} : { loadedBytes: metrics.loadedBytes }),
    ...(metrics.sourceHeight === undefined ? {} : { sourceHeight: metrics.sourceHeight }),
    ...(metrics.sourceWidth === undefined ? {} : { sourceWidth: metrics.sourceWidth }),
    ...(metrics.totalBytes === undefined ? {} : { totalBytes: metrics.totalBytes }),
    ...(includeDisplayTime ? { displayMs: Math.max(0, finishedAt - metrics.startedAt) } : {})
  };
}

const componentStyles = StyleSheet.create({
  accessibilityPager: {
    ...StyleSheet.absoluteFill
  },
  bottomBar: {
    alignItems: 'center',
    left: 0,
    position: 'absolute',
    right: 0,
    zIndex: 2
  },
  chromeSpacer: {
    height: 44,
    width: 44
  },
  disabledButton: {
    opacity: 0.55
  },
  documentOverlay: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center'
  },
  hiddenMedia: {
    opacity: 0
  },
  overlayBackground: {
    ...StyleSheet.absoluteFill,
    backgroundColor: '#000000'
  },
  page: {
    flex: 1
  },
  previewPage: {
    alignItems: 'center',
    justifyContent: 'center'
  },
  ringSlot: {
    ...StyleSheet.absoluteFill
  },
  ringViewport: {
    flex: 1,
    overflow: 'hidden'
  },
  transparentOverlay: {
    backgroundColor: 'transparent'
  }
});
