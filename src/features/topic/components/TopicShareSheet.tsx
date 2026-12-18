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
import RenderHTML, {
  defaultHTMLElementModels,
  TChildrenRenderer,
  type CustomBlockRenderer,
  type TNode
} from 'react-native-render-html';

import { FORUM_STICKER_TAG, INLINE_FORUM_IMAGE_TAG } from '@/domain/forum/forumContentMedia';
import { parseForumTopicLink } from '@/domain/forum/links';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import type { TopicDetail } from '@/domain/forum/models';
import { normalizeMediaReferrerPolicy } from '@/domain/forum/mediaReferrer';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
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
import { buildHtmlRenderingStyles, HTML_ALLOWED_INLINE_STYLES, useForumHtmlFonts } from '@/ui/content/forumHtmlStyles';
import { createForumStickerRenderers } from '@/ui/content/ForumStickerContent';
import { ForumContentWidthBoundary, useForumContentWidth } from '@/ui/content/ForumContentWidth';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createHtmlCustomElementModels } from '../rendering/htmlElementModels';
import { prepareTopicShareContent } from '../topicShareContent';
import { shareTopicImageFile } from '../shareTopicImageFile';
import { createTopicShareSheetStyles, shareImageStyles, sharePaper, sharePaperInset } from '../shareStyles';
import { TopicShareFooter, TopicShareHeader, TopicShareMeta, useShareAvatar } from './TopicSharePaper';

type ShareImageOptions = {
  decodeSize: { maxWidth: number; maxHeight: number };
  packOriginal: boolean;
  capture: TopicShareCaptureSession;
  mediaContext: ForumMediaRequestContext;
  nodeSeekUserAgent?: string;
  onComplete: (index: number) => void;
  onStart: (index: number) => void;
  onError: (problem?: 'failed' | 'timeout') => void;
  width: number;
};

const ShareImagesContext = createContext<{ limit: number; options: ShareImageOptions } | null>(null);
const tableModels = {
  table: defaultHTMLElementModels.table.extend({ getUADerivedStyleFromAttributes: () => ({}) }),
  th: defaultHTMLElementModels.th.extend({ getUADerivedStyleFromAttributes: () => ({}) }),
  td: defaultHTMLElementModels.td.extend({ getUADerivedStyleFromAttributes: () => ({}) })
};

const MAX_SHARE_IMAGE_HEIGHT = 10_000;
const MAX_SHARE_IMAGE_WIDTH = 1440;
const SHARE_IMAGE_BATCH_SIZE = 4;
// Keep the original decode budget even if every image needs to stay decoded (192 MiB at four bytes per pixel).
const MAX_SHARE_DECODE_PIXELS = 48 * 1024 * 1024;

function shareImageDecodeSize(imageCount: number): ShareImageOptions['decodeSize'] {
  const pixelsPerImage = Math.max(1, Math.floor(MAX_SHARE_DECODE_PIXELS / Math.max(1, imageCount)));
  const maxWidth = Math.min(MAX_SHARE_IMAGE_WIDTH, Math.floor(Math.sqrt(pixelsPerImage)));
  return { maxWidth, maxHeight: Math.min(MAX_SHARE_IMAGE_HEIGHT, Math.floor(pixelsPerImage / maxWidth)) };
}

type ShareImageAsset = { image: ImageRef | ImageURISource; dimensions?: { width: number; height: number } };

async function decodeShareImage(
  source: ImageURISource & { uri: string },
  declaredSvg: boolean,
  { decodeSize, packOriginal, onError }: Pick<ShareImageOptions, 'decodeSize' | 'packOriginal' | 'onError'>,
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
  const index = Number(tnode.attributes['data-share-image-index']);
  const eligible = images !== null && index < images.limit;
  const [enabled, setEnabled] = useState(false);
  // Redisplay can move the limit backwards. Keep each admitted image until this preview unmounts.
  useEffect(() => {
    if (eligible) setEnabled(true);
  }, [eligible]);
  if (!images) return null;
  return <ShareImageContent enabled={enabled} index={index} options={images.options} tnode={tnode} />;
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
  const { capture, decodeSize, packOriginal, mediaContext, nodeSeekUserAgent, onComplete, onError, onStart } = options;
  const contentWidth = useForumContentWidth();
  const [asset, setAsset] = useState<ShareImageAsset | null>(null);
  const observed = useRef({ loaded: false, displayed: false });
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [containerWidth, setContainerWidth] = useState(0);
  const uri = tnode.attributes.src;
  const declaredSvg =
    tnode.attributes['data-share-svg'] === 'true' || /\.svg(?:[?#]|$)/i.test(uri) || isLinuxDoPacketCover(uri);
  const referrerPolicy = normalizeMediaReferrerPolicy(tnode.attributes.referrerpolicy);
  useEffect(() => {
    if (!enabled || !mediaContext || !decodeSize) return;
    const controller = capture.beginImageLoad();
    if (!controller) return;
    let decoded: ImageRef | undefined;
    observed.current = { loaded: false, displayed: false };
    setAsset(null);
    onStart(index);
    void decodeShareImage(
      { uri, ...imageSourceFromUrl(uri, { mediaContext, nodeSeekUserAgent, referrerPolicy }) },
      declaredSvg,
      { decodeSize, packOriginal, onError },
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
          if (!controller.signal.aborted) onError(error instanceof RequestTimeoutError ? 'timeout' : 'failed');
        }
      )
      .finally(() => capture.finishImageLoad(controller));
    return () => {
      controller.abort();
      capture.finishImageLoad(controller);
      decoded?.release();
    };
  }, [
    declaredSvg,
    decodeSize,
    enabled,
    index,
    capture,
    packOriginal,
    mediaContext,
    nodeSeekUserAgent,
    onError,
    onStart,
    referrerPolicy,
    uri
  ]);
  const heightLimit = Math.min(Number(tnode.attributes['data-share-height']) || Infinity, MAX_SHARE_IMAGE_HEIGHT);
  const aspect = size.width ? size.height / size.width : 0;
  const decodedToBudget =
    !asset?.dimensions &&
    ((decodeSize.maxWidth < MAX_SHARE_IMAGE_WIDTH && size.width >= decodeSize.maxWidth - 1) ||
      (decodeSize.maxHeight < MAX_SHARE_IMAGE_HEIGHT && size.height >= decodeSize.maxHeight - 1));
  // A raster resized by the decoder still fills its allotted column using the original aspect ratio.
  const layoutWidth = Number(tnode.attributes['data-share-width']) || (decodedToBudget ? 0 : size.width);
  const width = Math.min(
    containerWidth || contentWidth,
    contentWidth,
    layoutWidth || options.width,
    aspect > 0 ? heightLimit / aspect : Infinity
  );
  const height = aspect > 0 ? Math.min(width * aspect, heightLimit) : 120;
  const inline = tnode.tagName === INLINE_FORUM_IMAGE_TAG;
  const sticker = tnode.tagName === FORUM_STICKER_TAG;
  const renderedImage = (
    <Image
      accessibilityLabel={tnode.attributes.alt || '正文图片'}
      source={asset?.image ?? null}
      cachePolicy={asset && !('release' in asset.image) ? 'none' : 'disk'}
      style={{ width, height }}
      contentFit="contain"
      transition={0}
      autoplay={false}
      onLoadStart={() => {
        // A native relayout can redisplay the same decoded image without reporting its dimensions again.
        observed.current.displayed = false;
        onStart(index);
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
        if (observed.current.displayed) onComplete(index);
      }}
      onDisplay={() => {
        if (!asset) return;
        observed.current.displayed = true;
        if (observed.current.loaded) onComplete(index);
      }}
      onError={() => onError()}
    />
  );
  if (inline) return renderedImage;
  return (
    <View
      style={sticker ? shareImageStyles.sticker : shareImageStyles.block}
      onLayout={({ nativeEvent }) => setContainerWidth(nativeEvent.layout.width)}
    >
      {renderedImage}
    </View>
  );
});

const ShareTableCell: CustomBlockRenderer = ({ TDefaultRenderer, ...props }) => {
  const [width, setWidth] = useState(0);
  return (
    <TDefaultRenderer {...props}>
      <View testID="topic-share-cell-content" onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
        <ForumContentWidthBoundary width={width}>
          <TChildrenRenderer tchildren={props.tnode.children} />
        </ForumContentWidthBoundary>
      </View>
    </TDefaultRenderer>
  );
};

const defaultTextProps = { selectable: false, textBreakStrategy: 'balanced' } as const;
const renderersProps = { a: { onPress: () => undefined } };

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

export function TopicSharePreview(props: TopicSharePreviewProps) {
  const { theme } = useReaderThemeStyles(createTopicShareSheetStyles);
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
  operation: 'share' | 'save' | null;
  retry: () => void;
}) {
  const { styles, theme, settings } = useReaderThemeStyles(createTopicShareSheetStyles);
  const { width: windowWidth, fontScale: systemFontScale } = useWindowDimensions();
  const { fontFamily, fontScale, lineHeight } = settings;
  const avatar = useShareAvatar(topic);
  const forumHtmlFonts = useForumHtmlFonts(fontFamily);
  const width = Math.min(windowWidth - 32, 480);
  const contentWidth = width - 2 * sharePaperInset;
  const { htmlBaseStyle, htmlClassesStyles, htmlIgnoredStyles, htmlTagsStyles } = useMemo(
    () =>
      buildHtmlRenderingStyles({
        settings: { fontFamily, fontScale, lineHeight },
        theme: sharePaper,
        enableDiscourseCallouts: isDiscourseSource(topic.source)
      }),
    [fontFamily, fontScale, lineHeight, topic.source]
  );
  const tagsStyles = useMemo(
    () => ({
      ...htmlTagsStyles,
      p: { ...htmlTagsStyles.p, marginBottom: 12 },
      a: { ...htmlTagsStyles.a, color: sharePaper.accent },
      blockquote: { ...htmlTagsStyles.blockquote, borderLeftColor: sharePaper.primary, color: sharePaper.muted },
      pre: { ...htmlTagsStyles.pre, fontFamily: 'monospace', whiteSpace: 'pre' as const },
      table: {
        ...htmlTagsStyles.table,
        borderLeftWidth: 1,
        borderTopWidth: 1,
        borderColor: sharePaper.line,
        marginBottom: 12
      },
      td: { ...htmlTagsStyles.td, flex: 1, flexShrink: 1, minWidth: 0 },
      th: { ...htmlTagsStyles.th, flex: 1, flexShrink: 1, minWidth: 0 }
    }),
    [htmlTagsStyles]
  );
  const models = useMemo(
    () => ({ ...createHtmlCustomElementModels(settings.lineHeight), ...tableModels }),
    [settings.lineHeight]
  );
  const renderers = useMemo(
    () => ({
      ...createForumStickerRenderers({
        fontScale: settings.fontScale,
        mediaContext,
        nodeSeekMediaUserAgent: nodeSeekUserAgent
      }),
      td: ShareTableCell,
      th: ShareTableCell,
      img: ShareImage,
      [INLINE_FORUM_IMAGE_TAG]: ShareImage,
      [FORUM_STICKER_TAG]: ShareImage
    }),
    [mediaContext, nodeSeekUserAgent, settings.fontScale]
  );
  const stackActions = windowWidth < 360 || settings.uiFontScale * systemFontScale > 1.3;
  const compactAuthor = windowWidth < 360 || fontScale * systemFontScale > 1.3;
  const scrollRef = useRef<ScrollViewInstance>(null);
  const [saved, setSaved] = useState(false);
  const [topBarHeight, setTopBarHeight] = useState(0);
  const [completed, setCompleted] = useState<ReadonlySet<number>>(() => new Set());
  const [height, setHeight] = useState(0);
  const [imageProblem, setImageProblem] = useState<'failed' | 'timeout' | null>(null);
  const [shareError, setShareError] = useState('');
  const document = useMemo(() => {
    try {
      return { kind: 'ready' as const, ...prepareTopicShareContent(topic) };
    } catch (error) {
      return { kind: 'error' as const, message: errorMessage(error) };
    }
  }, [topic]);
  const imageCount = document.kind === 'ready' ? document.imageCount : 0;
  const decodeSize = useMemo(() => shareImageDecodeSize(imageCount), [imageCount]);
  const source = useMemo(() => ({ html: document.kind === 'ready' ? document.html : '' }), [document]);
  const onImageComplete = useCallback(
    (index: number) => {
      if (!capture.active) return;
      setCompleted((current) => (current.has(index) ? current : new Set(current).add(index)));
    },
    [capture]
  );
  const onImageStart = useCallback(
    (index: number) => {
      if (!capture.active) return;
      capture.invalidateCapture();
      setCompleted((current) => {
        if (!current.has(index)) return current;
        const next = new Set(current);
        next.delete(index);
        return next;
      });
    },
    [capture]
  );
  const onImageError = useCallback(
    (problem: 'failed' | 'timeout' = 'failed') => {
      if (capture.stopPreview()) setImageProblem(problem);
    },
    [capture]
  );
  const imageOptions = useMemo(
    () => ({
      decodeSize,
      // For one batch, comparing a second decode can cost more memory than it saves.
      packOriginal: imageCount > SHARE_IMAGE_BATCH_SIZE,
      capture,
      mediaContext,
      nodeSeekUserAgent,
      onComplete: onImageComplete,
      onStart: onImageStart,
      onError: onImageError,
      width: contentWidth
    }),
    [
      capture,
      contentWidth,
      decodeSize,
      imageCount,
      mediaContext,
      nodeSeekUserAgent,
      onImageComplete,
      onImageError,
      onImageStart
    ]
  );
  const images = useMemo(
    () => ({ limit: completed.size + SHARE_IMAGE_BATCH_SIZE, options: imageOptions }),
    [completed.size, imageOptions]
  );
  const imagesReady = completed.size === imageCount && avatar.ready;
  useEffect(() => {
    if (document.kind === 'error' || imagesReady || imageProblem) return;
    const timeout = setTimeout(() => onImageError('timeout'), 30_000);
    return () => clearTimeout(timeout);
  }, [completed.size, document.kind, imagesReady, imageProblem, onImageError]);

  const imageError =
    imageProblem === 'failed' ? '有图片未能加载，请重试。' : imageProblem === 'timeout' ? '图片加载超时，请重试。' : '';
  const error = document.kind === 'error' ? document.message : imageError;
  const ready = !error && height > 0 && imagesReady;
  useLayoutEffect(() => {
    capture.observeReady(ready);
    if (!ready) capture.invalidateCapture();
  }, [capture, ready]);
  const exportImage = async (action: 'share' | 'save') => {
    const run = capture.claim(action);
    if (!run) return;
    setShareError('');
    let uri: string | undefined;
    let release: (() => void) | undefined;
    try {
      // Wait for the layout after the final decoded image before reading native pixels.
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (!capture.canCapture(run)) return;
      const captured = await captureLongTopicImage(scrollRef.current, run.signal);
      uri = captured.uri;
      release = captured.release;
      if (!capture.owns(run)) return;
      if (action === 'share') await shareTopicImageFile(uri, topic.title, () => capture.owns(run));
      else {
        // Load the gallery module only when the user chooses to save.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const imageSave: typeof import('@/platform/media/imageSave') = require('@/platform/media/imageSave');
        await imageSave.saveLocalImageFileToLibrary(uri, () => {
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
      release?.();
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
          {document.kind === 'ready' ? (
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
                    <RenderHTML
                      {...forumHtmlFonts}
                      contentWidth={contentWidth}
                      source={source}
                      baseStyle={htmlBaseStyle}
                      emSize={typeof htmlBaseStyle.fontSize === 'number' ? htmlBaseStyle.fontSize : 16}
                      tagsStyles={tagsStyles}
                      classesStyles={htmlClassesStyles}
                      allowedStyles={HTML_ALLOWED_INLINE_STYLES}
                      ignoredStyles={htmlIgnoredStyles}
                      customHTMLElementModels={models}
                      renderers={renderers}
                      defaultTextProps={defaultTextProps}
                      renderersProps={renderersProps}
                    />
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
