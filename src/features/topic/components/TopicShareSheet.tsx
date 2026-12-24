import { ActivityIndicator } from 'react-native-paper';
import { isLinuxDoPacketCover } from '@/domain/forum/linuxDoPacket';
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import {
  AccessibilityInfo,
  Modal,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
  type ImageURISource,
  type ScrollViewInstance
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { NavigationBackdropProvider, NavigationBackdropTarget } from '@/ui/navigation/NavigationGlass';
import { ArrowLeft, Check, Download, Share2, X } from 'lucide-react-native';
import { Image, type ImageRef } from 'expo-image';
import type { TNode } from 'react-native-render-html';
import { MemoizedTopicContentBlock } from './TopicContentBlock';
import { topicBodyRendererProps } from '../rendering/htmlStyles';
import { TopicBodyEngine, TopicBodyConfig, useTopicBodyRenderers } from '../rendering/TopicBodyRenderer';
import { FORUM_STICKER_TAG, INLINE_FORUM_IMAGE_TAG, isInlineForumImage } from '@/domain/forum/forumContentMedia';
import { parseForumTopicLink } from '@/domain/forum/links';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import type { TopicDetail } from '@/domain/forum/models';
import { normalizeMediaReferrerPolicy } from '@/domain/forum/mediaReferrer';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import { forumBlockImageDisplaySize } from '@/platform/media/imageDisplayDimensions';
import {
  inlineExpressionNeedsDimensions,
  inlineForumImageAlignmentStyle,
  inlineForumImageDisplaySize
} from '@/platform/media/inlineMedia';
import {
  cachedCompatibleSvgArtifact,
  recoverCompatibleSvgArtifact,
  refreshCompatibleSvgPoster
} from '@/platform/media/compatibleImageSources';
import { captureLongTopicImage, loadTopicShareImage } from '@/platform/media/topicShareCapture';
import type { ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import { errorMessage } from '@/platform/network/errors';
import { RequestTimeoutError } from '@/platform/network/request';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { buildHtmlRenderingStyles } from '@/ui/content/forumHtmlStyles';
import { createForumStickerRenderers } from '@/ui/content/ForumStickerContent';
import { useForumContentWidth } from '@/ui/content/ForumContentWidth';
import { ReaderStyleScope, useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { readerContentInset } from '@/ui/theme/layout';

import {
  forumImageRowAlignment,
  useContentBoundarySpacing,
  useContentImageSpacing
} from '../rendering/TopicContentPresentation';
import {
  MAX_SHARE_IMAGE_HEIGHT,
  MAX_SHARE_IMAGE_WIDTH,
  prepareTopicShareContent,
  type ShareImageSource
} from '../topicShareContent';
import { shareTopicImageFile } from '../shareTopicImageFile';
import { createTopicShareSheetStyles, shareImageStyles, sharePaper } from '../shareStyles';
import { TopicShareFooter, TopicShareHeader, TopicShareMeta, useShareAvatar } from './TopicSharePaper';

type ShareImageOptions = {
  sources: readonly ShareImageSource[];
  fontScale: number;
  lineHeight?: number;
  loading: ShareImageLoading;
};

type ShareImageLoading = {
  decodeSize: { maxWidth: number; maxHeight: number };
  packOriginal: boolean;
  capture: TopicShareCaptureSession;
  mediaContext: ForumMediaRequestContext;
  nodeSeekUserAgent?: string;
  onDisplayChange: (index: number, displayed: boolean) => void;
  onError: (problem?: 'failed' | 'timeout') => void;
};

const ShareImagesContext = createContext<{ limit: number; options: ShareImageOptions } | null>(null);
const MAX_SHARE_PAPER_WIDTH = 480;
const SHARE_IMAGE_BATCH_SIZE = 4;
// Keep the original decode budget even if every image needs to stay decoded (192 MiB at four bytes per pixel).
const MAX_SHARE_DECODE_PIXELS = 48 * 1024 * 1024;

function shareImageDecodeSize(imageCount: number): ShareImageLoading['decodeSize'] {
  const pixelsPerImage = Math.max(1, Math.floor(MAX_SHARE_DECODE_PIXELS / Math.max(1, imageCount)));
  const maxWidth = Math.min(MAX_SHARE_IMAGE_WIDTH, Math.floor(Math.sqrt(pixelsPerImage)));
  return { maxWidth, maxHeight: Math.min(MAX_SHARE_IMAGE_HEIGHT, Math.floor(pixelsPerImage / maxWidth)) };
}

type ShareImageAsset = { image: ImageRef | ImageURISource; dimensions?: { width: number; height: number } };

async function decodeShareImage(
  source: ImageURISource & { uri: string },
  declaredSvg: boolean,
  { decodeSize, packOriginal, onError }: ShareImageLoading,
  signal: AbortSignal
): Promise<ShareImageAsset> {
  const svgOptions = { signal, onTimeout: () => onError('timeout') };
  let artifact = cachedCompatibleSvgArtifact(source);
  if (!artifact && declaredSvg) {
    artifact = await recoverCompatibleSvgArtifact(source, svgOptions).catch((error) => {
      if (error instanceof RequestTimeoutError) throw error;
      return null;
    });
    if (signal.aborted) throw new Error('图片加载已取消');
    if (!artifact && isLinuxDoPacketCover(source.uri)) throw new Error('无法读取最新的红包封面');
  }
  if (!artifact) {
    try {
      return { image: await loadTopicShareImage(source, decodeSize, signal, packOriginal) };
    } catch (error) {
      if (signal.aborted || declaredSvg || error instanceof RequestTimeoutError) throw error;
      artifact = await recoverCompatibleSvgArtifact(source, svgOptions);
      if (!artifact || signal.aborted) throw error;
    }
  }
  if (artifact.noStore) {
    const width = artifact.posterSource.width || artifact.dimensions.width;
    const height = artifact.posterSource.height || artifact.dimensions.height;
    const fit = Math.min(1, decodeSize.maxWidth / width, decodeSize.maxHeight / height);
    return {
      image: {
        ...artifact.posterSource,
        width: Math.max(1, Math.floor(width * fit)),
        height: Math.max(1, Math.floor(height * fit)),
        scale: 1
      },
      dimensions: artifact.dimensions
    };
  }
  try {
    return {
      image: await loadTopicShareImage(artifact.posterSource, decodeSize, signal),
      dimensions: artifact.dimensions
    };
  } catch (error) {
    if (signal.aborted || error instanceof RequestTimeoutError) throw error;
    const refreshed = await refreshCompatibleSvgPoster(artifact, svgOptions);
    return {
      image: await loadTopicShareImage(refreshed.posterSource, decodeSize, signal),
      dimensions: refreshed.dimensions
    };
  }
}

function ShareImage({ tnode }: { tnode: TNode }) {
  const images = useContext(ShareImagesContext);
  if (!images) return null;
  const index = Number(tnode.attributes['data-share-image-index']);
  return <ShareImageContent enabled={index < images.limit} index={index} options={images.options} tnode={tnode} />;
}

const ShareImageContent = memo(function ShareImageContent({
  enabled,
  index,
  options,
  tnode
}: {
  enabled: boolean;
  index: number;
  options: ShareImageOptions;
  tnode: TNode;
}) {
  const { loading } = options;
  const contentWidth = useForumContentWidth();
  const [asset, setAsset] = useState<ShareImageAsset | null>(null);
  const observed = useRef({ loaded: false, displayed: false });
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [containerWidth, setContainerWidth] = useState(0);
  const { uri, attributes, svg } = options.sources[index];
  const declaredSvg = svg || /\.svg(?:[?#]|$)/i.test(uri) || isLinuxDoPacketCover(uri);
  const referrerPolicy = normalizeMediaReferrerPolicy(tnode.attributes.referrerpolicy);
  useEffect(() => {
    const { capture, mediaContext, nodeSeekUserAgent } = loading;
    if (!enabled) return;
    const controller = capture.beginImageLoad();
    if (!controller) return;
    let decoded: ImageRef | undefined;
    observed.current = { loaded: false, displayed: false };
    setAsset(null);
    loading.onDisplayChange(index, false);
    void decodeShareImage(
      { uri, ...imageSourceFromUrl(uri, { mediaContext, nodeSeekUserAgent, referrerPolicy }) },
      declaredSvg,
      loading,
      controller.signal
    )
      .then(
        (loaded) => {
          if (controller.signal.aborted) {
            if ('release' in loaded.image) loaded.image.release();
            return;
          }
          decoded = 'release' in loaded.image ? loaded.image : undefined;
          setAsset(loaded);
        },
        (error) => {
          if (!controller.signal.aborted) loading.onError(error instanceof RequestTimeoutError ? 'timeout' : 'failed');
        }
      )
      .finally(() => capture.finishImageLoad(controller));
    return () => {
      controller.abort();
      capture.finishImageLoad(controller);
      decoded?.release();
    };
  }, [declaredSvg, enabled, index, loading, referrerPolicy, uri]);
  const { decodeSize, onDisplayChange, onError } = loading;
  const spacing = useContentImageSpacing(tnode);
  const inline = tnode.tagName === INLINE_FORUM_IMAGE_TAG;
  const sticker = tnode.tagName === FORUM_STICKER_TAG;
  const aspect = size.width ? size.height / size.width : 0;
  const decodedToBudget =
    !asset?.dimensions &&
    ((decodeSize.maxWidth < MAX_SHARE_IMAGE_WIDTH && size.width >= decodeSize.maxWidth - 1) ||
      (decodeSize.maxHeight < MAX_SHARE_IMAGE_HEIGHT && size.height >= decodeSize.maxHeight - 1));
  let displaySize: typeof size;
  if (inline || sticker) {
    let intrinsic: typeof size | undefined = size;
    if (!sticker && isInlineForumImage(attributes)) {
      if (!inlineExpressionNeedsDimensions(attributes)) intrinsic = undefined;
    } else if (!sticker && decodedToBudget && aspect) {
      intrinsic = { width: contentWidth, height: contentWidth * aspect };
    }
    displaySize = inlineForumImageDisplaySize(attributes, options.fontScale, contentWidth, intrinsic);
    if (displaySize.height > MAX_SHARE_IMAGE_HEIGHT) {
      displaySize = {
        width: Math.max(1, (displaySize.width * MAX_SHARE_IMAGE_HEIGHT) / displaySize.height),
        height: MAX_SHARE_IMAGE_HEIGHT
      };
    }
  } else {
    // A raster resized by the decoder still fills its allotted column using the original aspect ratio.
    const width = Math.min(containerWidth || contentWidth, contentWidth);
    const intrinsic = decodedToBudget ? { width, height: width * aspect } : size;
    displaySize =
      aspect > 0
        ? forumBlockImageDisplaySize(attributes, intrinsic, width, MAX_SHARE_IMAGE_HEIGHT)
        : { width: Math.min(width, Number(attributes.width) || width), height: 120 };
  }
  const renderedImage = (
    <Image
      accessibilityLabel={tnode.attributes.alt || '正文图片'}
      source={asset?.image ?? null}
      cachePolicy={asset && !('release' in asset.image) ? 'none' : 'disk'}
      style={displaySize}
      contentFit="contain"
      transition={0}
      autoplay={false}
      onLoadStart={() => {
        // A native relayout can redisplay the same decoded image without reporting its dimensions again.
        observed.current.displayed = false;
        onDisplayChange(index, false);
      }}
      onLoad={({ source }) => {
        if (!asset) return;
        const dimensions = asset.dimensions || source;
        if (
          !Number.isFinite(source.width) ||
          !Number.isFinite(source.height) ||
          source.width <= 0 ||
          source.height <= 0
        ) {
          onError();
          return;
        }
        setSize(dimensions);
        observed.current.loaded = true;
        if (observed.current.displayed) onDisplayChange(index, true);
      }}
      onDisplay={() => {
        if (!asset) return;
        observed.current.displayed = true;
        if (observed.current.loaded) onDisplayChange(index, true);
      }}
      onError={() => onError()}
    />
  );
  if (inline) {
    return (
      <View
        style={[
          shareImageStyles.inline,
          inlineForumImageAlignmentStyle(attributes, displaySize, options.fontScale, options.lineHeight)
        ]}
      >
        {renderedImage}
      </View>
    );
  }
  if (sticker) return <View style={shareImageStyles.sticker}>{renderedImage}</View>;
  return (
    <View
      style={[shareImageStyles.block, { alignItems: forumImageRowAlignment(tnode) }, spacing]}
      onLayout={({ nativeEvent }) => setContainerWidth(nativeEvent.layout.width)}
    >
      {renderedImage}
    </View>
  );
});

/** Admission and cancellation belong to one export; preview readiness remains an independent native observation. */
class TopicShareCaptureSession {
  private run: AbortController | null = null;
  private readonly pendingImages = new Set<AbortController>();
  private phase: 'active' | 'stopped' | 'closed' = 'active';
  private ready = false;

  constructor(
    readonly attempt: number,
    private publishOperation: (action: 'share' | 'save' | null) => void
  ) {}

  mount() {
    if (this.phase === 'closed') this.phase = 'active';
  }
  close() {
    this.stopPreview();
    this.phase = 'closed';
  }
  beginImageLoad() {
    if (!this.active) return null;
    const controller = new AbortController();
    this.pendingImages.add(controller);
    return controller;
  }
  finishImageLoad(controller: AbortController) {
    this.pendingImages.delete(controller);
  }
  stopPreview() {
    if (!this.active) return false;
    this.phase = 'stopped';
    this.invalidateCapture();
    for (const controller of this.pendingImages) controller.abort();
    this.pendingImages.clear();
    return true;
  }
  get active() {
    return this.phase === 'active';
  }
  observeReady(ready: boolean) {
    this.ready = ready;
    if (!ready) this.invalidateCapture();
  }
  invalidateCapture() {
    this.run?.abort();
  }

  retryPreview() {
    if (this.phase !== 'stopped' || this.run) return null;
    this.close();
    return new TopicShareCaptureSession(this.attempt + 1, this.publishOperation);
  }

  claim(action: 'share' | 'save') {
    if (!this.ready || this.phase !== 'active' || this.run) return null;
    const run = new AbortController();
    this.run = run;
    this.publishOperation(action);
    return run;
  }

  owns(run: AbortController) {
    return this.run === run && !run.signal.aborted;
  }

  canCapture(run: AbortController) {
    return this.owns(run) && this.ready;
  }

  finish(run: AbortController) {
    if (this.run !== run) return;
    this.run = null;
    if (this.phase !== 'closed') this.publishOperation(null);
  }
}

type TopicShareSheetProps = {
  topic: TopicDetail;
  mediaContext: ForumMediaRequestContext;
  nodeSeekUserAgent?: string;
  onClose: () => void;
  onBack?: () => void;
};

export function TopicShareSheet(props: TopicShareSheetProps) {
  const { source, id, url } = props.topic;
  const target = useMemo(() => parseForumTopicLink(url), [url]);
  return <TopicSharePreview {...props} showQrCode={target?.source === source && target.id === id} />;
}

type TopicSharePreviewProps = TopicShareSheetProps & { showQrCode: boolean };
type ShareDocument = ReturnType<typeof prepareTopicShareContent> | { rows: null; images: []; error: string };

export function TopicSharePreview(props: TopicSharePreviewProps) {
  const { theme } = useReaderThemeStyles(createTopicShareSheetStyles);
  const document = useMemo<ShareDocument>(() => {
    try {
      return prepareTopicShareContent(props.topic);
    } catch (error) {
      return { rows: null, images: [], error: errorMessage(error) };
    }
  }, [props.topic]);
  const [operation, setOperation] = useState<'share' | 'save' | null>(null);
  const [capture, setCapture] = useState(() => new TopicShareCaptureSession(0, setOperation));
  useLayoutEffect(() => {
    capture.mount();
    return () => capture.close();
  }, [capture]);
  const close = () => {
    capture.close();
    props.onClose();
  };
  const back = () => {
    capture.close();
    (props.onBack ?? props.onClose)();
  };
  const retry = () => {
    const next = capture.retryPreview();
    if (next) setCapture(next);
  };

  return (
    <Modal visible backdropColor={theme.surface} animationType="slide" onRequestClose={back}>
      <NavigationBackdropProvider>
        <TopicShareAttempt
          key={capture.attempt}
          {...props}
          document={document}
          onClose={close}
          onBack={props.onBack && back}
          capture={capture}
          operation={operation}
          retry={retry}
        />
      </NavigationBackdropProvider>
    </Modal>
  );
}

// Layout, avatar display and decoded images all belong to this mounted preview.
function TopicShareAttempt({
  capture,
  document,
  operation,
  retry,
  topic,
  mediaContext,
  nodeSeekUserAgent,
  onClose,
  onBack,
  showQrCode
}: TopicSharePreviewProps & {
  capture: TopicShareCaptureSession;
  document: ShareDocument;
  operation: 'share' | 'save' | null;
  retry: () => void;
}) {
  const { styles, theme, settings } = useReaderThemeStyles(createTopicShareSheetStyles);
  const { width: windowWidth, fontScale: systemFontScale } = useWindowDimensions();
  const { fontFamily, fontScale, lineHeight } = settings;
  const avatar = useShareAvatar(topic);

  const width = Math.min(windowWidth, MAX_SHARE_PAPER_WIDTH);
  const contentWidth = width - 2 * readerContentInset;
  const htmlStyles = useMemo(
    () =>
      buildHtmlRenderingStyles({
        settings: { fontFamily, fontScale, lineHeight },
        theme: sharePaper,
        enableDiscourseCallouts: isDiscourseSource(topic.source)
      }),
    [fontFamily, fontScale, lineHeight, topic.source]
  );
  const { htmlBaseStyle } = htmlStyles;
  const renderersProps = useMemo(
    () => topicBodyRendererProps({ fontFamily, fontScale, lineHeight }, sharePaper.ink, () => undefined),
    [fontFamily, fontScale, lineHeight]
  );
  const staticRenderers = useMemo(
    () => ({
      ...createForumStickerRenderers({
        fontScale: settings.fontScale,
        mediaContext,
        nodeSeekMediaUserAgent: nodeSeekUserAgent,
        useContentBoundarySpacing
      }),
      img: ShareImage,
      [INLINE_FORUM_IMAGE_TAG]: ShareImage,
      [FORUM_STICKER_TAG]: ShareImage
    }),
    [mediaContext, nodeSeekUserAgent, settings.fontScale]
  );
  const renderers = useTopicBodyRenderers(staticRenderers, sharePaper, htmlBaseStyle.fontSize, 'fit');
  const stackActions = windowWidth < 360 || settings.uiFontScale * systemFontScale > 1.3;
  const compactAuthor = windowWidth < 360 || fontScale * systemFontScale > 1.3;
  const scrollRef = useRef<ScrollViewInstance>(null);
  const [saved, setSaved] = useState(false);
  const [topBarHeight, setTopBarHeight] = useState(0);
  const [{ completed, limit }, setBatch] = useState(() => ({
    completed: new Set<number>(),
    limit: SHARE_IMAGE_BATCH_SIZE
  }));
  const [height, setHeight] = useState(0);
  const [imageError, setImageError] = useState('');
  const [shareError, setShareError] = useState('');
  const sources = document.images;
  const imageCount = sources.length;
  const onImageError = useCallback(
    (problem: 'failed' | 'timeout' = 'failed') => {
      if (capture.stopPreview()) {
        setImageError(problem === 'timeout' ? '图片加载超时，请重试。' : '有图片未能加载，请重试。');
      }
    },
    [capture]
  );
  // A font or line-height change reflows decoded images without starting a new load.
  const loading = useMemo<ShareImageLoading>(
    () => ({
      decodeSize: shareImageDecodeSize(imageCount),
      // For one batch, comparing a second decode can cost more memory than it saves.
      packOriginal: imageCount > SHARE_IMAGE_BATCH_SIZE,
      capture,
      mediaContext,
      nodeSeekUserAgent,
      onDisplayChange(index, displayed) {
        if (!capture.active) return;
        if (!displayed) capture.invalidateCapture();
        setBatch((current) => {
          if (current.completed.has(index) === displayed) return current;
          const next = new Set(current.completed);
          if (displayed) next.add(index);
          else next.delete(index);
          // A redisplay suspends capture without revoking an earlier admission.
          const nextLimit = Math.min(imageCount, next.size + SHARE_IMAGE_BATCH_SIZE);
          return { completed: next, limit: Math.max(current.limit, nextLimit) };
        });
      },
      onError: onImageError
    }),
    [capture, imageCount, mediaContext, nodeSeekUserAgent, onImageError]
  );
  const imageOptions = useMemo(
    () => ({ sources, fontScale, lineHeight: htmlBaseStyle.lineHeight, loading }),
    [sources, fontScale, htmlBaseStyle.lineHeight, loading]
  );
  const images = useMemo(() => ({ limit, options: imageOptions }), [limit, imageOptions]);
  const imagesReady = completed.size === imageCount && avatar.ready;
  useEffect(() => {
    if (!document.rows || imagesReady || imageError) return;
    const timeout = setTimeout(() => onImageError('timeout'), 30_000);
    return () => clearTimeout(timeout);
  }, [completed.size, document.rows, imagesReady, imageError, onImageError]);

  const error = document.rows ? imageError : document.error;
  const ready = !error && height > 0 && imagesReady;
  useLayoutEffect(() => capture.observeReady(ready), [capture, ready]);
  const exportImage = async (action: 'share' | 'save') => {
    const run = capture.claim(action);
    if (!run) return;
    setShareError('');
    let captured: Awaited<ReturnType<typeof captureLongTopicImage>> | undefined;
    try {
      // Wait for the layout after the final decoded image before reading native pixels.
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (!capture.canCapture(run)) return;
      captured = await captureLongTopicImage(scrollRef.current, run.signal);
      if (!capture.owns(run)) return;
      if (action === 'share') await shareTopicImageFile(captured.uri, topic.title, () => capture.owns(run));
      else {
        // Load the gallery module only when the user chooses to save.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const imageSave: typeof import('@/platform/media/imageSave') = require('@/platform/media/imageSave');
        await imageSave.saveLocalImageFileToLibrary(captured.uri, () => {
          if (!capture.owns(run)) throw new Error('图片保存已取消');
        });
        if (capture.owns(run)) {
          setSaved(true);
          AccessibilityInfo.announceForAccessibility('已保存到相册');
        }
      }
    } catch (cause) {
      if (capture.owns(run)) setShareError(`${action === 'share' ? '分享' : '保存'}失败：${errorMessage(cause)}`);
    } finally {
      captured?.release();
      capture.finish(run);
    }
  };

  return (
    <SafeAreaView style={styles.root}>
      <View
        style={[styles.toolbar, styles.toolbarLayer]}
        onLayout={(event) => setTopBarHeight(event.nativeEvent.layout.height)}
      >
        <IconButton
          icon={onBack ? ArrowLeft : X}
          label={onBack ? '返回分享方式' : '关闭'}
          iconOnly
          ghost
          onPress={onBack ?? onClose}
        />
        <View style={styles.headingGroup}>
          <Text accessibilityRole="header" style={styles.heading}>
            正文长图
          </Text>
          {imageCount ? <Text style={styles.subtitle}>{imageCount} 张图片</Text> : null}
        </View>
        {onBack ? (
          <IconButton icon={X} label="关闭" iconOnly ghost onPress={onClose} />
        ) : (
          <View style={styles.headerSpacer} />
        )}
      </View>
      <NavigationBackdropTarget active testID="share-glass-content" topInset={topBarHeight}>
        {/* Cache just the viewport while the progress indicator animates. Export draws the full content separately. */}
        <View style={styles.preview} renderToHardwareTextureAndroid={operation !== null}>
          {document.rows ? (
            <ScrollView
              overScrollMode="never"
              ref={scrollRef}
              testID="topic-share-content"
              style={[styles.paper, { width }]}
              contentContainerStyle={styles.canvas}
              removeClippedSubviews={false}
              onContentSizeChange={(_width, nextHeight) => {
                if (capture.active) setHeight(nextHeight);
              }}
            >
              <View style={styles.frame}>
                <View style={styles.card}>
                  <TopicShareHeader topic={topic} photo={avatar.photo} compact={compactAuthor} />
                  <ShareImagesContext.Provider value={images}>
                    <ReaderStyleScope value={{ settings, theme: sharePaper }}>
                      <TopicBodyEngine settings={settings} styles={htmlStyles}>
                        <TopicBodyConfig renderers={renderers} renderersProps={renderersProps}>
                          {document.rows.map((row) => (
                            <MemoizedTopicContentBlock
                              key={row.keySuffix}
                              row={row}
                              contentWidth={contentWidth}
                              presentation="paper"
                              selectable={false}
                            />
                          ))}
                        </TopicBodyConfig>
                      </TopicBodyEngine>
                    </ReaderStyleScope>
                  </ShareImagesContext.Provider>
                  <TopicShareMeta topic={topic} />
                </View>
                <TopicShareFooter url={topic.url} showQrCode={showQrCode} />
              </View>
            </ScrollView>
          ) : null}
          {!error && !shareError && !ready ? (
            <View pointerEvents="none" style={styles.statusOverlay}>
              <ActivityIndicator accessible={false} size={15} color={theme.primary} />
              <Text accessibilityLiveRegion="polite" style={styles.status}>
                {imageCount ? `加载图片 ${completed.size}/${imageCount}` : '生成预览中'}
              </Text>
            </View>
          ) : null}
        </View>
      </NavigationBackdropTarget>
      <View testID="topic-share-actions" style={styles.actions}>
        {error || shareError ? (
          <View style={styles.errorRow}>
            <Text accessibilityRole="alert" style={styles.error}>
              {error || shareError}
            </Text>
            {imageError ? <AppButton compact label="重新加载图片" onPress={retry} /> : null}
          </View>
        ) : null}
        <View style={[styles.actionRow, stackActions && styles.stackedActions]}>
          <View style={[styles.actionSlot, stackActions && styles.stackedButton]}>
            <AppButton
              accessibilityLabel={saved ? '已保存到相册' : '保存到相册'}
              icon={saved ? Check : Download}
              label={operation === 'save' ? '保存中' : saved ? '已保存到相册' : '保存到相册'}
              loading={operation === 'save'}
              disabled={!ready || operation !== null || saved}
              onPress={() => void exportImage('save')}
            />
          </View>
          <View style={[styles.actionSlot, stackActions && styles.stackedButton]}>
            <AppButton
              accessibilityLabel="分享图片"
              variant="solid"
              icon={Share2}
              label={operation === 'share' ? '准备中' : '分享图片'}
              loading={operation === 'share'}
              disabled={!ready || operation !== null}
              onPress={() => void exportImage('share')}
            />
          </View>
        </View>
      </View>
    </SafeAreaView>
  );
}
