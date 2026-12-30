import { BusyIndicator } from '@/ui/controls/BusyIndicator';
import { recordUserInteraction } from '@/platform/activity/userPresence';
import { isLinuxDoPacketCover } from '@/domain/forum/linuxDoPacket';
import { createListenerSet } from '@/domain/shared/listenerSet';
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
  useReducedMotion,
  useSharedValue,
  withTiming,
  type SharedValue
} from 'react-native-reanimated';
import { runOnUISync, scheduleOnRN } from 'react-native-worklets';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ResumableZoom, fitContainer, type ResumableZoomRefType } from 'react-native-zoom-toolkit';
import { X } from 'lucide-react-native';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import { imagePreviewItemAt, type ImagePreviewItem, type ImagePreviewList } from '@/platform/media/imagePreviewCatalog';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { NavigationBackdropProvider, NavigationBackdropTarget, NavigationGlass } from '@/ui/navigation/NavigationGlass';
import { type ReaderTheme } from '@/ui/theme/tokens';
import {
  cachedCompatibleSvgArtifactForIdentity,
  nativeSvgAnimationUri,
  promoteCachedCompatibleSvgArtifact,
  recoverCompatibleSvgArtifact,
  refreshCompatibleSvgPoster,
  type CompatibleSvgArtifact
} from '@/platform/media/compatibleImageSources';
import { useForumMediaRequestContext } from '@/platform/media/mediaSessionEpoch';
import { forumMediaTargetClass, type ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import {
  markOriginalImageDisplayed,
  originalImageDisplayIdentity,
  lastOriginalImageDisplay
} from '@/platform/media/originalImageLoading';
import {
  previewBitmapDecodeTarget,
  previewMaxScale,
  type PreviewBitmapDecodeTarget
} from '@/platform/media/previewBitmapBudget';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { diagnosticRef, type DiagnosticFields, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { useReadNetworkRuntimeGeneration } from '@/platform/network/readNetworkRuntime';
import { CompatibleSvgDocumentView, useSvgForeground } from '@/ui/content/CompatibleSvgDocumentView';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { PreviewPageLoadLayer } from './PreviewPageLoadLayer';
import { PreviewRegionImage, type PreviewRegion } from './PreviewRegionImage';
import { createImagePreviewModalStyles, previewStyles as componentStyles } from './styles';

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
  owner: PreviewLoadOwner;
  artifact?: CompatibleSvgArtifact;
  animationUri?: string;
  svgView?: 'ready' | 'exited';
  svgPoster?: 'ready' | 'failed';
  cachedOriginalPath?: string | null;
  region?: PreviewRegion;
  regionEligible?: boolean;
  resolution?: PreviewResolution;
};
type PreviewResolution = { height: number; width: number; svg?: boolean };
type PreviewImageLoadMetrics = {
  cacheType?: ImageLoadEventData['cacheType'];
  firstProgressAt?: number;
  loadedAt?: number;
  loadedBytes?: number;
  maxLoadedBytes?: number;
  sourceHeight?: number;
  sourceWidth?: number;
  startedAt: number;
  totalBytes?: number;
};

// Slot reuse ends an image request. A change of the selected page only ends its visible wait.
class PreviewLoadOwner {
  metrics: PreviewImageLoadMetrics = { startedAt: 0 };
  readonly svgArtifactConsumer = new AbortController();
  readonly sourceIdentity: string;
  private readonly changes = createListenerSet();
  readonly subscribe = this.changes.subscribe;
  private state: PreviewStatus | 'unsupported' | 'retired' | { recovery: symbol } = 'loading';
  private poster: 'unused' | 'working' | 'done' = 'unused';
  private diagnostic?: { trace: DiagnosticTrace; fallback: boolean };
  private timer?: ReturnType<typeof setTimeout>;
  private expires = 0;

  constructor(
    readonly requestIdentity: string,
    public runtimeGeneration: number,
    readonly retryVersion = 0
  ) {
    this.sourceIdentity = requestIdentity + ':' + retryVersion;
  }
  get retired() {
    return this.state === 'retired';
  }
  get settled() {
    return this.state === 'loaded' || this.state === 'failed';
  }
  get nativeFailed() {
    return this.state === 'unsupported' || typeof this.state === 'object';
  }
  get recovery() {
    return typeof this.state === 'object' ? this.state.recovery : undefined;
  }
  getStatus = (): PreviewStatus => (this.state === 'loaded' || this.state === 'failed' ? this.state : 'loading');
  settle(outcome: 'loaded' | 'failed') {
    if (this.retired || this.state === outcome) return;
    this.state = outcome;
    this.changes.notify();
  }
  nativeError() {
    if (this.state === 'loading') this.state = 'unsupported';
  }
  beginRecovery() {
    if (this.state !== 'unsupported') return null;
    const recovery = Symbol();
    this.state = { recovery };
    return recovery;
  }
  invalidateRecovery() {
    if (this.recovery) this.state = 'unsupported';
  }
  claimPosterRefresh() {
    if (this.poster === 'working') return 'busy';
    if (this.retired || this.poster === 'done') return 'already-attempted';
    this.poster = 'working';
    return 'started';
  }
  finishPosterRefresh() {
    this.poster = 'done';
  }
  reopenSettled() {
    if (!this.settled) return false;
    this.state = 'loading';
    this.changes.notify();
    return true;
  }
  begin(uri: string, source: ForumMediaRequestContext['contentSource'], fallback = false) {
    if (this.settled || this.retired) return;
    if (this.diagnostic) {
      if (fallback) this.diagnostic.fallback = true;
      return;
    }
    this.metrics = { startedAt: Date.now() };
    const trace = beginDiagnosticTrace(
      'media',
      'load',
      {
        source: source ?? 'unknown',
        surface: 'preview',
        mediaRole: 'preview-active',
        candidateKind: 'lightbox',
        mediaRef: diagnosticRef('media', uri),
        mediaClass: forumMediaTargetClass(uri, source)
      },
      this.metrics.startedAt
    );
    this.diagnostic = { trace, fallback };
  }
  finish(reason: 'stale' | 'loaded' | 'timeout' | 'native-error' | 'fallback-error', fallback = false) {
    if (!this.diagnostic) return;
    const svg = fallback || this.diagnostic.fallback;
    const success = reason === 'loaded';
    const now = Date.now();
    finishDiagnosticTrace(
      this.diagnostic.trace,
      success ? 'success' : reason === 'stale' ? 'stale' : 'failure',
      {
        ...previewImageMetricFields(this.metrics, now, success),
        fallback: svg ? 'svg' : 'none',
        terminalReason: svg && success ? 'fallback-loaded' : reason
      },
      now
    );
    this.diagnostic = undefined;
  }
  progress(loaded: number, total: number) {
    if (this.retired || this.settled) return;
    const metrics = this.metrics;
    if (!Number.isFinite(loaded) || loaded < 0) return;
    metrics.loadedBytes = loaded;
    metrics.totalBytes = total;
    if (loaded <= (metrics.maxLoadedBytes ?? 0)) return;
    const now = Date.now();
    metrics.firstProgressAt ??= now;
    metrics.maxLoadedBytes = loaded;
    this.expires = now + IMAGE_LOAD_TIMEOUT_MS;
  }
  watch(timeout: () => void) {
    this.expires = Date.now() + IMAGE_LOAD_TIMEOUT_MS;
    const check = () => {
      if (this.retired || this.settled) return;
      const remaining = this.expires - Date.now();
      if (remaining > 0) this.timer = setTimeout(check, remaining);
      else timeout();
    };
    check();
    return () => clearTimeout(this.timer);
  }

  dispose() {
    clearTimeout(this.timer);
    this.finish('stale');
    this.state = 'retired';
    this.svgArtifactConsumer.abort();
  }
}

type ImagePreviewModalProps = {
  preview: ImagePreviewList | null;
  nodeSeekMediaUserAgent?: string;
  onClose: () => void;
  onSave?: (index: number, displayedCover?: DisplayedPacketCover) => void;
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
  styles: ReturnType<typeof createImagePreviewModalStyles>;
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
  selectedIndex: number;
  slots: PreviewRingSlot[];
};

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

function windowAt(
  preview: ImagePreviewList,
  centerIndex: number,
  centerSlot = centerIndex % 3,
  selectedIndex = centerIndex
): PreviewRingState {
  const slots: PreviewRingSlot[] = [];
  for (const role of [-1, 0, 1] as const) {
    const index = centerIndex + role;
    const slot = (centerSlot + role + 3) % 3;
    const page =
      index >= 0 && index < preview.items.length ? { index, item: imagePreviewItemAt(preview, index) } : null;
    slots[slot] = { page, role, slot };
  }
  return { centerIndex, selectedIndex, slots };
}

type PageTurn =
  { phase: 'inactive' | 'idle' | 'publishing'; step: number } | { phase: 'moving'; step: number; zoomReset: boolean };

class PreviewRingController {
  ring: PreviewRingState;
  epoch = 0;
  private turn: PageTurn = { phase: 'inactive', step: -1 };
  private target: number;
  private revision = -1;
  private external?: number;
  constructor(
    private preview: ImagePreviewList,
    index: number
  ) {
    this.ring = windowAt(preview, index);
    this.target = index;
  }
  get activeIndex() {
    return this.ring.selectedIndex;
  }
  get desiredIndex() {
    return this.external ?? this.target;
  }
  get itemCount() {
    return this.preview.items.length;
  }
  get transitioning() {
    return this.turn.phase === 'moving' || this.turn.phase === 'publishing';
  }
  get needsRebuild() {
    return this.external !== undefined;
  }
  activate() {
    this.turn = { phase: 'idle', step: -1 };
    this.revision = -1;
    this.target = this.activeIndex;
    if (this.ring.centerIndex !== this.activeIndex) this.ring = windowAt(this.preview, this.activeIndex);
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
  rebuild(index: number) {
    this.external = undefined;
    this.ring = windowAt(this.preview, index);
    return { count: this.itemCount, epoch: this.activate(), ring: this.ring };
  }
  requestExternal(preview: ImagePreviewList, index: number, busy: () => boolean) {
    const previous = this.preview;
    this.preview = preview;
    if (
      previous.items !== preview.items ||
      previous.contentSource !== preview.contentSource ||
      previous.displayOverride !== preview.displayOverride
    )
      return 'rebuild';
    if (index === previous.index || (!this.needsRebuild && index === this.activeIndex)) return 'unchanged';
    this.external = index;
    return this.transitioning || busy() ? 'deferred' : 'rebuild';
  }
  syncTarget(epoch: number, target: number, revision: number) {
    if (!this.isCurrentEpoch(epoch) || revision < this.revision || this.needsRebuild) return false;
    this.target = clampIndex(target, this.itemCount);
    this.revision = revision;
    return !this.transitioning && this.target !== this.ring.centerIndex;
  }
  beginStep(epoch: number, step: number, target: number, revision: number, zoomReset: boolean) {
    if (!this.isCurrentEpoch(epoch) || step <= this.turn.step) return false;
    this.syncTarget(epoch, target, revision);
    this.turn = { phase: 'moving', step, zoomReset };
    return zoomReset;
  }
  cancelStep(epoch: number, step: number, current: number, revision: number) {
    if (!this.isCurrentEpoch(epoch) || step < this.turn.step) return false;
    this.turn = { phase: 'idle', step };
    this.syncTarget(epoch, current, revision);
    return true;
  }
  commitStep(epoch: number, step: number, kind: 'prepare' | 'select', index: number, slot: number) {
    if (!this.isCurrentEpoch(epoch) || step < this.turn.step) return null;
    if (step === this.turn.step && this.turn.phase !== 'moving') return null;
    if (this.external !== undefined) return { kind: 'rebuild', index: this.external } as const;
    const leavingIndex = this.activeIndex;
    const selected = kind === 'select' ? index : leavingIndex;
    const shouldResetZoom = selected !== leavingIndex && !(this.turn.phase === 'moving' && this.turn.zoomReset);
    this.ring = windowAt(this.preview, index, slot, selected);
    this.turn = { phase: 'publishing', step };
    return { kind: 'published', leavingIndex, ring: this.ring, shouldResetZoom } as const;
  }
}

const FITTED_REGION: PreviewRegion = { scale: 1, viewport: { height: 1, width: 1, x: 0, y: 0 } };

function currentPreviewRegion(reference: ResumableZoomRefType | null): PreviewRegion {
  const state = reference?.getState();
  const rect = reference?.getVisibleRect?.();
  const childWidth = state?.childSize?.width;
  const childHeight = state?.childSize?.height;
  const stateScale = state?.scale;
  const scale = typeof stateScale === 'number' && Number.isFinite(stateScale) && stateScale > 0 ? stateScale : 1;
  if (!rect || !childWidth || !childHeight) {
    return { scale, viewport: FITTED_REGION.viewport };
  }
  const x = clampUnit(rect.x / childWidth);
  const y = clampUnit(rect.y / childHeight);
  const right = clampUnit((rect.x + rect.width) / childWidth);
  const bottom = clampUnit((rect.y + rect.height) / childHeight);
  if (right <= x || bottom <= y) {
    return { scale, viewport: FITTED_REGION.viewport };
  }
  return { scale, viewport: { height: bottom - y, width: right - x, x, y } };
}

function clampUnit(value: number) {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

export function ImagePreviewModal({ preview, ...props }: ImagePreviewModalProps) {
  const sessionContext = useForumMediaRequestContext(preview?.contentSource);
  const mediaContext = useMemo(
    () => (preview?.referrer ? { ...sessionContext, referrer: preview.referrer } : sessionContext),
    [preview?.referrer, sessionContext]
  );
  if (!preview?.items.length) return null;
  return <PreviewGallery {...props} preview={preview} mediaContext={mediaContext} />;
}

type PreviewGalleryProps = ImagePreviewModalProps & {
  mediaContext: ForumMediaRequestContext;
  preview: ImagePreviewList;
};

function PreviewGallery({ preview, mediaContext, ...props }: PreviewGalleryProps) {
  // 同一图库切换线路时重建图片请求和手势，保留已提交页。关闭预览才释放图库。
  const requestedIndex = clampIndex(preview.index, preview.items.length);
  const [previewRing] = useState(() => new PreviewRingController(preview, requestedIndex));
  return (
    <ImagePreviewModalContent
      key={mediaContext.sessionIdentity}
      {...props}
      preview={preview}
      previewRing={previewRing}
      requestedIndex={requestedIndex}
      mediaContext={mediaContext}
    />
  );
}

function ImagePreviewModalContent({
  preview,
  previewRing,
  requestedIndex,
  nodeSeekMediaUserAgent,
  mediaContext,
  onClose,
  onSave,
  onVisibleImageChange,
  onInteraction
}: PreviewGalleryProps & { previewRing: PreviewRingController; requestedIndex: number }) {
  const { styles, theme } = useReaderThemeStyles(createImagePreviewModalStyles);
  const { width, height, scale: windowScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const previewCount = preview.items.length;
  const [ring, setRing] = useState(() => previewRing.ring);
  const activeIndex = ring.selectedIndex;
  const [activeZoomed, setActiveZoomed] = useState(false);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [saving, setSaving] = useState(false);
  const savePending = useRef(false);
  const displayedPacket = useRef<DisplayedPacketCover>(null);
  const [animatedSvgZoomSuspended, setAnimatedSvgZoomSuspended] = useState(false);
  const [resolutions, setResolutions] = useState<Record<string, PreviewResolution>>({});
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
    setRing(currentRing);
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
      zoomRefs.get(previewRing.activeIndex)?.reset(false);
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
      zoomGestureActive,
      zoomRefs
    ]
  );

  useEffect(() => {
    const result = previewRing.requestExternal(preview, requestedIndex, pageIsBusy);
    if (result === 'rebuild') rebuildRing(requestedIndex);
  }, [pageIsBusy, preview, previewRing, rebuildRing, requestedIndex]);

  const activeItem = imagePreviewItemAt(preview, activeIndex);
  const activeRequestIdentity = useMemo(
    () => (activeItem ? previewOriginal(activeItem, mediaContext, nodeSeekMediaUserAgent).identity : ''),
    [activeItem, mediaContext, nodeSeekMediaUserAgent]
  );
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
      reportInteraction();
      setAnimatedSvgZoomSuspended(true);
    },
    [previewRing, reportInteraction, zoomGestureActive]
  );
  const applySettledZoom = useCallback(
    (scale: number) => {
      zoomGestureActive.value = false;
      const zoomed = Math.abs(scale - 1) > 0.001;
      setActiveZoomed(zoomed);
      setAnimatedSvgZoomSuspended(zoomed);
    },
    [zoomGestureActive]
  );
  const resetZoomForIndex = useCallback(
    (index: number) => {
      zoomRefs.get(index)?.reset(false);
      activeZoomScale.value = 1;
      zoomGestureActive.value = false;
      setActiveZoomed(false);
      setAnimatedSvgZoomSuspended(false);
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
    (epoch: number, stepId: number, targetIndex: number, revision: number, resetZoomNow: boolean) => {
      if (previewRing.beginStep(epoch, stepId, targetIndex, revision, resetZoomNow)) {
        resetZoomForIndex(previewRing.activeIndex);
      }
    },
    [previewRing, resetZoomForIndex]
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
    (epoch: number, stepId: number, kind: 'prepare' | 'select', targetIndex: number, targetSlot: number) => {
      const committed = previewRing.commitStep(epoch, stepId, kind, targetIndex, targetSlot);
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
      scheduleOnRN(commitRingStep, ringEpochOnUI.value, stepId, kind, target, targetSlot);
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
      // 手指可先移到下一张。保存跟随已提交的页码，阅读计时仍等实际显示。
      await onSave(activeIndex, packet && packet.cover === activeItem?.originalUri ? packet : undefined);
    } finally {
      savePending.current = false;
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }, [activeIndex, activeItem?.originalUri, onSave]);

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

  return (
    <Modal visible transparent animationType="none" onRequestClose={closePreview}>
      <NavigationBackdropProvider>
        <GestureHandlerRootView
          onTouchStart={recordUserInteraction}
          onTouchMove={recordUserInteraction}
          style={styles.imagePreviewOverlay}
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
  const { source: originalSource, identity: requestIdentity } = useMemo(
    () => previewOriginal(item, mediaContext, nodeSeekUserAgent),
    [item, mediaContext, nodeSeekUserAgent]
  );
  const { cachedArtifact, displayedBeforeMount } = useMemo(() => {
    return {
      cachedArtifact: cachedCompatibleSvgArtifactForIdentity(requestIdentity),
      displayedBeforeMount: lastOriginalImageDisplay(requestIdentity) !== undefined
    };
  }, [requestIdentity]);
  // Reuse the native view, but release the previous image's resources when its
  // slot changes hands. Only the shared cache can supply a poster on a return visit.
  const [image, setImage] = useState<PreviewImageState>(() => ({
    owner: new PreviewLoadOwner(requestIdentity, runtimeGeneration)
  }));
  const { owner: logicalLoadOwner, resolution, regionEligible, cachedOriginalPath, svgView, svgPoster } = image;
  if (logicalLoadOwner.requestIdentity !== requestIdentity) {
    setImage({ owner: new PreviewLoadOwner(requestIdentity, runtimeGeneration) });
  }
  const { retryVersion, sourceIdentity, svgArtifactConsumer } = logicalLoadOwner;
  const updateImage = useCallback(
    (result: Omit<PreviewImageState, 'owner'>) => {
      setImage((current) => (current.owner === logicalLoadOwner ? { ...current, ...result } : current));
    },
    [logicalLoadOwner]
  );

  const publishResolution = useCallback(
    (value: PreviewResolution) => {
      updateImage({ resolution: value });
      onResolution(requestIdentity, value);
    },
    [onResolution, requestIdentity, updateImage]
  );
  const zoomRef = useRef<ResumableZoomRefType>(null);
  const activeRef = useCommittedRef(active);

  const status = useSyncExternalStore(
    logicalLoadOwner.subscribe,
    logicalLoadOwner.getStatus,
    logicalLoadOwner.getStatus
  );
  useEffect(() => {
    if (cachedArtifact) {
      promoteCachedCompatibleSvgArtifact(requestIdentity);
    }
  }, [cachedArtifact, requestIdentity]);
  const knownArtifact = image.artifact ?? cachedArtifact;
  const activeArtifact = active ? knownArtifact : null;
  const currentPoster = useCommittedRef(knownArtifact);
  const reducedMotion = useReducedMotion();
  const foreground = useSvgForeground();
  const animate = active && !reducedMotion;
  const activeAnimatedArtifact = animate && knownArtifact?.animated ? knownArtifact : null;
  const nativeAnimation =
    animate && !knownArtifact && image.animationUri ? { documentDataUri: image.animationUri, requestIdentity } : null;
  const animation = foreground ? (activeAnimatedArtifact ?? nativeAnimation) : null;
  const svgViewReady = !!animation && svgView === 'ready';
  const showSvgDocument =
    svgViewReady && (!animatedSvgZoomSuspended || (!!activeAnimatedArtifact && svgPoster !== 'ready'));
  // Backgrounding releases Chromium, while leaving the page also replaces its poster.
  if (!active && (svgPoster || image.region)) {
    updateImage({ svgView: undefined, svgPoster: undefined, region: undefined });
  } else if (!animation && svgView) updateImage({ svgView: undefined });
  const currentRegion = image.region ?? FITTED_REGION;
  const [regionSuspended, setRegionSuspended] = useState(false);
  const underlayUri =
    !knownArtifact && status !== 'loaded' && item.displayUri !== item.originalUri ? item.displayUri : null;
  const displaySource = useMemo(
    () =>
      underlayUri === null
        ? null
        : (imageSourceFromUrl(underlayUri, {
            mediaContext,
            nodeSeekUserAgent,
            referrerPolicy: item.referrerPolicy
          }) as ImageURISource),
    [underlayUri, item.referrerPolicy, mediaContext, nodeSeekUserAgent]
  );
  useLayoutEffect(() => {
    if (!active) return;
    onVisibleImageChange?.(status === 'loaded' ? item : null);
    return () => onVisibleImageChange?.(null);
  }, [active, item, onVisibleImageChange, status]);
  const suppressLoadingOverlay =
    displayedBeforeMount && !knownArtifact && !logicalLoadOwner.nativeFailed && retryVersion === 0;
  const attachZoomRef = useCallback(
    (reference: ResumableZoomRefType | null) => {
      zoomRef.current = reference;
      onRegisterZoom(index, reference);
    },
    [index, onRegisterZoom]
  );
  const syncPreviewRegion = useCallback(
    (limit = Infinity) => {
      const { scale, viewport } = currentPreviewRegion(zoomRef.current);
      const region = { scale: Math.min(scale, limit), viewport };
      updateImage({ region });
      return region.scale;
    },
    [updateImage]
  );
  const startZoomGesture = useCallback(() => {
    setRegionSuspended(true);
    onZoomGestureStart(index);
  }, [index, onZoomGestureStart]);
  const settleZoomGesture = useCallback(() => {
    setRegionSuspended(false);
    onZoomGestureSettled(index, syncPreviewRegion());
  }, [index, onZoomGestureSettled, syncPreviewRegion]);

  const isCurrentLoad = useCallback(() => !logicalLoadOwner.retired, [logicalLoadOwner]);
  const isActiveLoad = useCallback(() => activeRef.current && isCurrentLoad(), [activeRef, isCurrentLoad]);
  const currentDiagnostic = useCallback(
    (fallback = false) => {
      if (isActiveLoad()) logicalLoadOwner.begin(item.originalUri, mediaContext.contentSource, fallback);
    },
    [isActiveLoad, logicalLoadOwner, item.originalUri, mediaContext.contentSource]
  );
  const settleLoaded = useCallback(
    (fallback: boolean) => {
      if (!isCurrentLoad() || logicalLoadOwner.settled) return;
      markOriginalImageDisplayed(logicalLoadOwner.requestIdentity);
      logicalLoadOwner.finish('loaded', fallback);
      logicalLoadOwner.settle('loaded');
    },
    [isCurrentLoad, logicalLoadOwner]
  );
  const settleFailure = useCallback(
    (fallback: boolean, reason: 'native-error' | 'timeout' | 'fallback-error') => {
      if (!isCurrentLoad()) return;
      logicalLoadOwner.finish(reason, fallback);
      logicalLoadOwner.settle('failed');
    },
    [isCurrentLoad, logicalLoadOwner]
  );
  const waitForSvgPoster = useCallback(() => {
    if (logicalLoadOwner.reopenSettled()) currentDiagnostic(true);
  }, [logicalLoadOwner, currentDiagnostic]);

  useEffect(() => {
    if (svgView !== 'exited' || !activeAnimatedArtifact || status === 'failed') return;
    if (svgPoster === 'failed' || !activeAnimatedArtifact.posterSource.uri) settleFailure(true, 'fallback-error');
    else if (svgPoster !== 'ready') waitForSvgPoster();
  }, [activeAnimatedArtifact, settleFailure, status, svgPoster, svgView, waitForSvgPoster]);

  const recoverSvgArtifact = useCallback(
    async (diagnosticSource = originalSource) => {
      if (!isActiveLoad()) return;
      const recovery = logicalLoadOwner.beginRecovery();
      if (recovery === null) return;
      currentDiagnostic(true);
      try {
        const artifact = await recoverCompatibleSvgArtifact(diagnosticSource, {
          signal: svgArtifactConsumer.signal
        });
        if (!isActiveLoad() || recovery !== logicalLoadOwner.recovery) {
          return;
        }
        logicalLoadOwner.invalidateRecovery();
        if (!artifact) {
          settleFailure(true, 'native-error');
          return;
        }
        updateImage({ artifact, svgView: undefined, svgPoster: undefined });
        logicalLoadOwner.metrics = {
          ...logicalLoadOwner.metrics,
          loadedAt: Date.now(),
          sourceHeight: artifact.dimensions.height,
          sourceWidth: artifact.dimensions.width
        };
        publishResolution(artifact.dimensions);
      } catch {
        if (recovery === logicalLoadOwner.recovery) {
          settleFailure(true, 'fallback-error');
        }
      }
    },
    [
      currentDiagnostic,
      isActiveLoad,
      originalSource,
      logicalLoadOwner,
      publishResolution,
      settleFailure,
      svgArtifactConsumer,
      updateImage
    ]
  );

  useLayoutEffect(() => {
    if (logicalLoadOwner.retired) {
      const owner = new PreviewLoadOwner(requestIdentity, logicalLoadOwner.runtimeGeneration, retryVersion);
      setImage((current) => (current.owner === logicalLoadOwner ? { ...current, owner } : current));
    }
    return () => logicalLoadOwner.dispose();
  }, [logicalLoadOwner, requestIdentity, retryVersion]);

  useEffect(() => {
    if (activeArtifact) publishResolution(activeArtifact.dimensions);
  }, [activeArtifact, publishResolution]);

  useEffect(() => {
    if (!active) {
      logicalLoadOwner.invalidateRecovery();
      logicalLoadOwner.finish('stale');
      return;
    }
    currentDiagnostic(!!knownArtifact);
    if (logicalLoadOwner.nativeFailed && !knownArtifact) void recoverSvgArtifact();
  }, [active, logicalLoadOwner, knownArtifact, currentDiagnostic, recoverSvgArtifact]);

  useEffect(() => {
    if (active && foreground && status === 'loading')
      return logicalLoadOwner.watch(() => settleFailure(false, 'timeout'));
  }, [active, foreground, status, logicalLoadOwner, settleFailure]);

  useEffect(() => {
    if (!active) {
      setRegionSuspended(false);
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
        if (cancelled || !isActiveLoad()) {
          return;
        }
        updateImage({ cachedOriginalPath: filePath });
        if (filePath) {
          syncPreviewRegion();
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [active, knownArtifact, originalSource, regionEligible, isActiveLoad, status, syncPreviewRegion, updateImage]);

  const imageSize = useMemo(() => {
    const layoutResolution = knownArtifact?.dimensions || resolution || item.displaySize;
    if (!layoutResolution?.width || !layoutResolution.height) {
      return { width, height };
    }
    return fitContainer(layoutResolution.width / layoutResolution.height, { width, height });
  }, [height, item.displaySize, knownArtifact?.dimensions, resolution, width]);

  const retry = useCallback(() => {
    if (!isActiveLoad()) return;
    logicalLoadOwner.dispose();
    const owner = new PreviewLoadOwner(requestIdentity, runtimeGeneration, retryVersion + 1);
    setImage((current) =>
      current.owner === logicalLoadOwner
        ? { owner, resolution: current.resolution, artifact: current.artifact }
        : current
    );
  }, [logicalLoadOwner, isActiveLoad, requestIdentity, retryVersion, runtimeGeneration]);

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
    syncPreviewRegion(maxScale);
  }, [active, index, maxScale, onZoomClamped, syncPreviewRegion]);
  useEffect(() => {
    if (runtimeGeneration <= logicalLoadOwner.runtimeGeneration) return;
    if (status === 'loaded') logicalLoadOwner.runtimeGeneration = runtimeGeneration;
    else if (active) retry();
  }, [active, logicalLoadOwner, retry, runtimeGeneration, status]);

  function isCurrentPoster() {
    return (
      isCurrentLoad() &&
      currentPoster.current === knownArtifact &&
      (!knownArtifact?.animated || activeRef.current === active)
    );
  }

  async function handleImageError(diagnosticSource: ImageURISource) {
    if (!knownArtifact) {
      if (!isCurrentLoad()) return;
      logicalLoadOwner.nativeError();
      return recoverSvgArtifact(diagnosticSource);
    }
    if (!isCurrentPoster()) return;
    if (!activeRef.current) return settleFailure(true, 'fallback-error');
    if (activeAnimatedArtifact) updateImage({ svgPoster: undefined });
    const rejectPoster = () => {
      if (!isCurrentLoad() || currentPoster.current !== knownArtifact) return;
      if (activeAnimatedArtifact) updateImage({ svgPoster: 'failed' });
      else settleFailure(true, 'fallback-error');
    };
    const refresh = logicalLoadOwner.claimPosterRefresh();
    if (refresh === 'busy') return;
    if (refresh === 'already-attempted') return rejectPoster();
    if (!activeAnimatedArtifact || !logicalLoadOwner.settled) waitForSvgPoster();
    try {
      const refreshed = await refreshCompatibleSvgPoster(knownArtifact, { signal: svgArtifactConsumer.signal });
      if (!isCurrentLoad()) return;
      updateImage({ artifact: refreshed, svgPoster: undefined });
      publishResolution(refreshed.dimensions);
    } catch {
      rejectPoster();
    } finally {
      logicalLoadOwner.finishPosterRefresh();
    }
  }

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
              showSvgDocument={showSvgDocument}
              showContinuityPoster={animatedSvgZoomSuspended || !svgViewReady}
              svgRegion={activeZoomed && !regionSuspended ? currentRegion : FITTED_REGION}
              displaySource={displaySource}
              item={item}
              decodeTarget={decodeTarget}
              index={index}
              knownArtifact={knownArtifact}
              mediaSessionIdentity={mediaContext.sessionIdentity}
              originalSource={originalSource}
              requestIdentity={requestIdentity}
              retryVersion={retryVersion}
              sourceIdentity={sourceIdentity}
              onDisplay={() => {
                if (knownArtifact && !isCurrentPoster()) return;
                if (activeAnimatedArtifact) updateImage({ svgPoster: 'ready' });
                // Playback upgrades a usable poster and does not own the image's load deadline.
                settleLoaded(!!knownArtifact);
              }}
              onError={handleImageError}
              onLoad={(event) => {
                const source = event.source;
                if (!isCurrentLoad()) return;
                updateImage({
                  animationUri: reducedMotion ? undefined : nativeSvgAnimationUri(source),
                  regionEligible:
                    source.isAnimated !== true &&
                    source.mediaType !== 'image/svg+xml' &&
                    !SVG_IMAGE_URI_PATTERN.test(item.originalUri.trim())
                });
                if (source.width > 0 && source.height > 0) {
                  const nextResolution = {
                    width: source.width,
                    height: source.height,
                    svg: source.mediaType === 'image/svg+xml' ? true : undefined
                  };
                  logicalLoadOwner.metrics = {
                    ...logicalLoadOwner.metrics,
                    cacheType: event.cacheType,
                    loadedAt: Date.now(),
                    sourceHeight: source.height,
                    sourceWidth: source.width
                  };
                  publishResolution(nextResolution);
                }
              }}
              onLoadStart={() => {
                if (isCurrentLoad() && !logicalLoadOwner.settled) currentDiagnostic();
              }}
              onProgress={({ loaded, total }) => logicalLoadOwner.progress(loaded, total)}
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
                if (isActiveLoad() && nextResolution.width > 0 && nextResolution.height > 0) {
                  publishResolution(nextResolution);
                }
              }}
            />
          ) : null}
        </View>
      </ResumableZoom>
      {animation && status !== 'failed' && svgView !== 'exited' ? (
        <View pointerEvents="none" style={componentStyles.documentOverlay}>
          <View style={[componentStyles.previewPage, imageSize]}>
            <CompatibleSvgDocumentView
              key={`${animation.requestIdentity}:${retryVersion}`}
              artifact={animation}
              style={[StyleSheet.absoluteFill, showSvgDocument ? null : componentStyles.hiddenMedia]}
              onLoad={() => {
                if (!isActiveLoad()) return;
                updateImage({ svgView: 'ready' });
                if (activeAnimatedArtifact) settleLoaded(true);
              }}
              onError={() => {
                if (isActiveLoad()) updateImage({ svgView: 'exited' });
              }}
            />
          </View>
        </View>
      ) : null}
      {active && status === 'loading' && !suppressLoadingOverlay ? (
        <View accessibilityLiveRegion="polite" pointerEvents="none" style={styles.imagePreviewState}>
          <BusyIndicator color={theme.onOverlay} />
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

function previewOriginal(item: ImagePreviewItem, mediaContext: ForumMediaRequestContext, nodeSeekUserAgent?: string) {
  const source = imageSourceFromUrl(item.originalUri, {
    mediaContext,
    nodeSeekUserAgent,
    referrerPolicy: item.referrerPolicy
  }) as ImageURISource & { cacheKey?: string };
  return { source, identity: originalImageDisplayIdentity(source) };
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
