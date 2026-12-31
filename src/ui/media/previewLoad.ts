import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ImageURISource } from 'react-native';
import type { ImageLoadEventData } from 'expo-image';
import { createListenerSet } from '@/domain/shared/listenerSet';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import { previewImagePolicy, type ImagePreviewItem } from '@/platform/media/imagePreviewCatalog';
import {
  cachedCompatibleSvgArtifactForIdentity,
  nativeSvgAnimationUri,
  promoteCachedCompatibleSvgArtifact,
  recoverCompatibleSvgArtifact,
  refreshCompatibleSvgPoster,
  type CompatibleSvgArtifact
} from '@/platform/media/compatibleImageSources';
import { forumMediaTargetClass, type ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import {
  markOriginalImageDisplayed,
  originalImageDisplayIdentity,
  lastOriginalImageDisplay
} from '@/platform/media/originalImageLoading';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { diagnosticRef, type DiagnosticFields, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { useReadNetworkRuntimeGeneration } from '@/platform/network/readNetworkRuntime';

const IMAGE_LOAD_TIMEOUT_MS = 30_000;
const SVG_IMAGE_URI_PATTERN = /(?:^data:image\/svg\+xml(?:[;,]|$)|\.svg(?:[?#&]|$))/i;

export type PreviewResolution = { height: number; width: number; svg?: boolean };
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

export function previewOriginal(
  item: ImagePreviewItem,
  mediaContext: ForumMediaRequestContext,
  nodeSeekUserAgent?: string
) {
  const source = imageSourceFromUrl(item.originalUri, {
    mediaContext,
    nodeSeekUserAgent,
    referrerPolicy: item.referrerPolicy
  }) as ImageURISource & { cacheKey?: string };
  return {
    source,
    identity: originalImageDisplayIdentity(source),
    uri: item.originalUri,
    contentSource: mediaContext.contentSource
  };
}

type PreviewRequest = ReturnType<typeof previewOriginal>;
// 同一图片离开再选中可重启恢复。每次恢复独立标识，拒绝前一次的迟到结果。
type PreviewSnapshot = {
  phase: 'loading' | 'unsupported' | symbol | 'loaded' | 'failed';
  artifact: CompatibleSvgArtifact | null;
  animationUri?: string;
  svgView?: 'ready' | 'exited';
  svgPoster?: 'ready' | 'failed';
  cachedOriginalPath?: string | null;
  regionEligible?: boolean;
  resolution?: PreviewResolution;
};

// 一个请求只有一份可渲染结果。相邻页可以继续预热，但只有当前页等待超时或发起 SVG 恢复。
// 复用物理槽、重试、关闭时才真正释放请求，原生回调和已排队的异步结果都由此失效。
export class PreviewLoad {
  private readonly controller = new AbortController();
  private readonly changes = createListenerSet();
  private snapshot: PreviewSnapshot;
  private metrics: PreviewImageLoadMetrics = { startedAt: 0 };
  private poster: 'unused' | 'working' | 'done' = 'unused';
  private diagnostic?: { trace: DiagnosticTrace; fallback: boolean };
  private timer?: ReturnType<typeof setTimeout>;
  private expires = 0;
  readonly subscribe = this.changes.subscribe;
  readonly getSnapshot = () => this.snapshot;
  readonly sourceIdentity: string;
  readonly displayedBeforeMount: boolean;

  constructor(
    readonly request: PreviewRequest,
    private selected: boolean,
    private runtimeGeneration: number,
    readonly retryVersion = 0,
    previous?: PreviewSnapshot
  ) {
    this.sourceIdentity = request.identity + ':' + retryVersion;
    this.displayedBeforeMount = lastOriginalImageDisplay(request.identity) !== undefined;
    this.snapshot = {
      phase: 'loading',
      artifact: previous ? previous.artifact : cachedCompatibleSvgArtifactForIdentity(request.identity),
      resolution: previous?.resolution
    };
  }

  get retired() {
    return this.controller.signal.aborted;
  }
  get active() {
    return this.selected && !this.retired;
  }
  private get settled() {
    return this.snapshot.phase === 'loaded' || this.snapshot.phase === 'failed';
  }
  private update(fields: Partial<PreviewSnapshot>) {
    if (this.retired) return;
    this.snapshot = { ...this.snapshot, ...fields };
    this.changes.notify();
  }
  select(active: boolean) {
    if (this.retired) return;
    this.selected = active;
    const { phase, artifact, svgView, svgPoster } = this.snapshot;
    if (!active) {
      this.finish('stale');
      if (typeof phase === 'symbol' || svgView || svgPoster) {
        this.update({
          phase: typeof phase === 'symbol' ? 'unsupported' : phase,
          svgView: undefined,
          svgPoster: undefined
        });
      }
      return;
    }
    this.begin(!!artifact);
    if (phase === 'unsupported') void this.recover(this.request.source);
  }
  retryForGeneration(next: number) {
    if (next <= this.runtimeGeneration) return false;
    if (this.snapshot.phase !== 'loaded') return this.active;
    this.runtimeGeneration = next;
    return false;
  }
  restart(generation = this.runtimeGeneration, retryVersion = this.retryVersion) {
    return new PreviewLoad(this.request, this.selected, generation, retryVersion, this.snapshot);
  }
  dispose() {
    clearTimeout(this.timer);
    this.finish('stale');
    this.controller.abort();
  }

  // 加载成功取实际显示回调。尺寸、缓存命中和动图播放器创建都不代表用户已看到。
  displayed(fallback = false) {
    if (this.retired || this.settled) return;
    markOriginalImageDisplayed(this.request.identity);
    this.finish('loaded', fallback);
    this.update({ phase: 'loaded' });
  }
  fail(reason: 'native-error' | 'timeout' | 'fallback-error', fallback = false) {
    if (this.retired || this.snapshot.phase === 'failed') return;
    this.finish(reason, fallback);
    this.update({ phase: 'failed' });
  }
  loaded(event: ImageLoadEventData, reducedMotion: boolean) {
    if (this.retired || this.snapshot.artifact) return;
    const { source } = event;
    const { width, height } = source;
    const svg = source.mediaType === 'image/svg+xml';
    const fields: Partial<PreviewSnapshot> = {
      animationUri: reducedMotion ? undefined : nativeSvgAnimationUri(source),
      regionEligible:
        source.isAnimated !== true &&
        !svg &&
        !SVG_IMAGE_URI_PATTERN.test(this.request.uri.trim()) &&
        previewImagePolicy(this.request.source.uri || '').cachePolicy === 'disk'
    };
    if (width > 0 && height > 0) {
      fields.resolution = { width, height, svg: svg || undefined };
      this.recordDimensions(fields.resolution);
      this.metrics.cacheType = event.cacheType;
    }
    this.update(fields);
  }
  private recordDimensions(size: PreviewResolution) {
    this.metrics.loadedAt = Date.now();
    this.metrics.sourceHeight = size.height;
    this.metrics.sourceWidth = size.width;
  }
  cachePath(path: string | null) {
    if (this.active) this.update({ cachedOriginalPath: path });
  }
  regionSize(size: PreviewResolution) {
    if (this.active && size.width > 0 && size.height > 0) this.update({ resolution: size });
  }

  nativeError(source: ImageURISource) {
    if (this.retired || this.snapshot.phase !== 'loading' || this.snapshot.artifact) return;
    this.update({ phase: 'unsupported' });
    return this.recover(source);
  }
  private async recover(source: ImageURISource) {
    if (!this.active || this.snapshot.phase !== 'unsupported') return;
    const recovery = Symbol('svg-recovery');
    this.update({ phase: recovery });
    this.begin(true);
    const isCurrent = () => this.active && this.snapshot.phase === recovery;
    try {
      const artifact = await recoverCompatibleSvgArtifact(source, { signal: this.controller.signal });
      if (!isCurrent()) return;
      if (!artifact) return this.fail('native-error', true);
      this.recordDimensions(artifact.dimensions);
      this.update({
        phase: 'loading',
        artifact,
        resolution: artifact.dimensions,
        svgView: undefined,
        svgPoster: undefined
      });
    } catch {
      if (isCurrent()) this.fail('fallback-error', true);
    }
  }
  private waitForPoster() {
    if (!this.settled) return;
    this.update({ phase: 'loading' });
    this.begin(true);
  }
  private ownsPoster(artifact: CompatibleSvgArtifact, active: boolean) {
    return !this.retired && this.snapshot.artifact === artifact && (!artifact.animated || this.selected === active);
  }
  posterDisplayed(artifact: CompatibleSvgArtifact, active: boolean, animated: boolean) {
    if (!this.ownsPoster(artifact, active)) return;
    if (animated) this.update({ svgPoster: 'ready' });
    this.displayed(true);
  }
  async posterFailed(artifact: CompatibleSvgArtifact, active: boolean, animated: boolean) {
    if (!this.ownsPoster(artifact, active)) return;
    if (!this.active) return this.fail('fallback-error', true);
    if (animated) this.update({ svgPoster: undefined });
    const rejectPoster = () => {
      if (this.retired || this.snapshot.artifact !== artifact) return;
      if (animated && this.snapshot.svgView !== 'exited') this.update({ svgPoster: 'failed' });
      else this.fail('fallback-error', true);
    };
    if (this.poster === 'working') return;
    if (this.poster === 'done') return rejectPoster();
    this.poster = 'working';
    if (!animated || !this.settled) this.waitForPoster();
    try {
      // 已开始的重建跟随请求而非当前选择，翻到相邻页也保留结果。
      const refreshed = await refreshCompatibleSvgPoster(artifact, { signal: this.controller.signal });
      this.update({ artifact: refreshed, resolution: refreshed.dimensions, svgPoster: undefined });
    } catch {
      rejectPoster();
    } finally {
      this.poster = 'done';
    }
  }
  documentReady() {
    if (!this.active) return;
    this.update({ svgView: 'ready' });
    if (this.snapshot.artifact?.animated) this.displayed(true);
  }
  documentExited() {
    if (!this.active) return;
    this.update({ svgView: 'exited' });
    const { artifact, svgPoster, phase } = this.snapshot;
    if (!artifact?.animated || phase === 'failed') return;
    if (svgPoster === 'failed' || !artifact.posterSource.uri) this.fail('fallback-error', true);
    else if (svgPoster !== 'ready') this.waitForPoster();
  }
  releaseDocument() {
    if (this.snapshot.svgView) this.update({ svgView: undefined });
  }

  begin(fallback = false) {
    if (!this.active || this.settled) return;
    const { uri, contentSource: source } = this.request;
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
  private finish(reason: 'stale' | 'loaded' | 'timeout' | 'native-error' | 'fallback-error', fallback = false) {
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
  watch() {
    this.expires = Date.now() + IMAGE_LOAD_TIMEOUT_MS;
    const check = () => {
      if (this.retired || this.settled) return;
      const remaining = this.expires - Date.now();
      if (remaining > 0) this.timer = setTimeout(check, remaining);
      else this.fail('timeout');
    };
    check();
    return () => clearTimeout(this.timer);
  }
}

export function usePreviewLoad(
  item: ImagePreviewItem,
  mediaContext: ForumMediaRequestContext,
  nodeSeekUserAgent: string | undefined,
  active: boolean,
  foreground: boolean
) {
  const generation = useReadNetworkRuntimeGeneration(mediaContext.contentSource);
  const request = useMemo(
    () => previewOriginal(item, mediaContext, nodeSeekUserAgent),
    [item, mediaContext, nodeSeekUserAgent]
  );
  const [load, setLoad] = useState(() => new PreviewLoad(request, active, generation));
  if (load.request.identity !== request.identity) setLoad(new PreviewLoad(request, active, generation));
  const snapshot = useSyncExternalStore(load.subscribe, load.getSnapshot, load.getSnapshot);
  const { phase, artifact } = snapshot;
  const status = phase === 'loaded' || phase === 'failed' ? phase : 'loading';

  useLayoutEffect(() => {
    // React 重放挂载时，旧回调仍指向已退役的请求。
    if (load.retired) setLoad((current) => (current === load ? load.restart() : current));
    return () => load.dispose();
  }, [load]);
  useLayoutEffect(() => load.select(active), [active, load]);
  useEffect(() => {
    if (artifact) promoteCachedCompatibleSvgArtifact(request.identity);
  }, [artifact, request.identity]);
  useEffect(() => {
    if (active && foreground && status === 'loading') return load.watch();
  }, [active, foreground, status, load]);

  const retry = useCallback(() => {
    if (!load.active) return;
    load.dispose();
    setLoad(load.restart(generation, load.retryVersion + 1));
  }, [load, generation]);
  useEffect(() => {
    if (load.retryForGeneration(generation)) retry();
  }, [active, load, retry, generation, status]);

  return { load, snapshot, status, retry };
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
