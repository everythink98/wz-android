import { ActivityIndicator } from 'react-native-paper';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { AppWebView } from '@/ui/AppWebView';
import type { CustomBlockRenderer } from 'react-native-render-html';
import type { ReaderSettings } from '@/domain/reader/readerData';
import { imageRequestHeadersForUrl, mediaReferrerIdentity } from '@/platform/media/imageRequestSource';
import { inlineForumImageDisplaySize } from '@/platform/media/inlineMedia';
import { nsEmbedFromUrl, shouldAllowBilibiliWebViewNavigation } from '@/domain/forum/videoEmbeds';
import { type ReaderTheme } from '@/ui/theme/tokens';
import type { HtmlRenderers } from './types';
import {
  videoStickerBrowserHtml,
  VIDEO_STICKER_READY_MESSAGE,
  VIDEO_STICKER_ERROR_MESSAGE,
  VIDEO_STICKER_PROGRESS_MESSAGE
} from './videoStickerDocument';
import { createHtmlRendererStyles } from './htmlStyles';
import { useContentBoundarySpacing } from './TopicContentPresentation';
import { FORUM_AUDIO_TAG, FORUM_LINK_CARD_TAG, FORUM_VIDEO_STICKER_TAG, FORUM_VIDEO_TAG } from '@/domain/forum/html';
import { forumExpressionLabel } from '@/domain/forum/forumContentMedia';
import { isNodeSeekHost } from '@/domain/forum/sourceCatalog';
import type { ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import { createForumStickerRenderers } from '@/ui/content/ForumStickerContent';
import { useTopicBodyMediaLease, useTopicBodyPlaybackEnabled } from '../media/TopicBodyMediaCoordinator';
import { ManagedTopicContentAudio, ManagedTopicContentVideo } from '../media/ManagedTopicContentVideo';
import { ManagedTopicMediaImage } from '../media/ManagedTopicMediaImage';
import { useForumContentWidth } from '@/ui/content/ForumContentWidth';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { supportsWebmSticker, WebmSticker, type StickerSource } from '@/ui/media/WebmSticker';
import {
  normalizeMediaReferrerPolicy,
  type MediaReferrerContext,
  type MediaReferrerPolicy
} from '@/domain/forum/mediaReferrer';
import { embedStyles } from './mediaStyles';

function isVideoStickerUrl(url: string) {
  return /\.(?:webm|mp4|mov)(?:[?#].*)?$/i.test(url);
}

// Match the small Fluent clips accepted by WebmStickerView. Other stickers keep their browser path.
const nativeStickerUrl = /^https:\/\/(?:www\.)?nodeseek\.com\/static\/image\/sticker\/emoji\/\d{2}\.webm$/;

function videoStickerRequestHeaders(
  url: string,
  mediaContext: ForumMediaRequestContext,
  userAgent?: string,
  referrerPolicy?: MediaReferrerPolicy
): Record<string, string> | undefined {
  const headers = imageRequestHeadersForUrl(url, { mediaContext, nodeSeekUserAgent: userAgent, referrerPolicy });
  return headers
    ? {
        ...headers,
        Accept: 'video/webm,video/mp4,video/*,*/*;q=0.8'
      }
    : undefined;
}

function ForumVideoStickerPlayback({
  document,
  hasPreview,
  loadingColor,
  nativeSource,
  nodeSeekUserAgent,
  requestIdentity
}: {
  document: NonNullable<ReturnType<typeof videoStickerBrowserDocument>>;
  hasPreview: boolean;
  loadingColor: string;
  nativeSource?: StickerSource;
  nodeSeekUserAgent?: string;
  requestIdentity: string;
}) {
  const [browserOnly, setBrowserOnly] = useState(false);
  const native = nativeSource && !browserOnly && supportsWebmSticker();
  const lease = useTopicBodyMediaLease({
    kind: native ? 'nativeSticker' : hasPreview ? 'stickerAnimation' : 'stickerWithoutPreview',
    requestIdentity
  });
  const currentAttempt = useCommittedRef(lease.admitted ? lease.attemptId : null);
  if (!lease.admitted) return <View pointerEvents="none" style={embedStyles.stickerVideoFill} />;
  if (native && nativeSource) {
    return (
      <WebmSticker
        key={lease.attemptId}
        pointerEvents="none"
        source={nativeSource}
        playing={lease.playing}
        style={embedStyles.stickerVideoFill}
        testID={`topic-native-sticker-${lease.attemptId}`}
        onStickerReady={() => lease.settle('displayed')}
        onStickerUnsupported={() => {
          // Re-enter the normal browser queue, including its stricter scroll gate.
          if (currentAttempt.current === lease.attemptId) setBrowserOnly(true);
        }}
      />
    );
  }
  return (
    <ForumVideoStickerDocument
      key={`${requestIdentity}:${lease.attemptId}`}
      document={document}
      lease={lease}
      loadingColor={loadingColor}
      nodeSeekUserAgent={nodeSeekUserAgent}
    />
  );
}

function ForumVideoStickerDocument({
  document,
  lease,
  loadingColor,
  nodeSeekUserAgent
}: {
  document: NonNullable<ReturnType<typeof videoStickerBrowserDocument>>;
  lease: ReturnType<typeof useTopicBodyMediaLease>;
  loadingColor: string;
  nodeSeekUserAgent?: string;
}) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const currentStatus = useRef(status);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const isCurrent = () => mounted.current && currentStatus.current !== 'failed';
  const publish = (next: typeof status) => {
    currentStatus.current = next;
    setStatus(next);
  };
  const fail = () => {
    if (!isCurrent()) return;
    lease.settle('error');
    publish('failed');
  };
  if (status === 'failed') {
    return <View pointerEvents="none" style={embedStyles.stickerVideoFill} />;
  }
  return (
    <>
      <AppWebView
        allowFileAccess={false}
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
        allowsInlineMediaPlayback
        bounces={false}
        containerStyle={embedStyles.stickerVideoFill}
        domStorageEnabled={false}
        geolocationEnabled={false}
        javaScriptCanOpenWindowsAutomatically={false}
        javaScriptEnabled
        mediaPlaybackRequiresUserAction={false}
        mixedContentMode="never"
        onContentProcessDidTerminate={fail}
        onError={fail}
        onHttpError={fail}
        onLoadProgress={(event) => {
          if (isCurrent()) lease.progress(event.nativeEvent.progress);
        }}
        onMessage={(event) => {
          if (!isCurrent()) return;
          if (event.nativeEvent.data.startsWith(`${VIDEO_STICKER_PROGRESS_MESSAGE}:`)) {
            lease.progress(Number(event.nativeEvent.data.slice(VIDEO_STICKER_PROGRESS_MESSAGE.length + 1)));
          } else if (event.nativeEvent.data === VIDEO_STICKER_READY_MESSAGE) {
            lease.settle('displayed');
            publish('ready');
          } else if (event.nativeEvent.data === VIDEO_STICKER_ERROR_MESSAGE) {
            fail();
          }
        }}
        onRenderProcessGone={fail}
        onShouldStartLoadWithRequest={(request) =>
          request.isTopFrame === false || isVideoStickerBootstrapUrl(request.url, document.source.baseUrl)
        }
        originWhitelist={['*']}
        pointerEvents="none"
        scrollEnabled={false}
        setSupportMultipleWindows={false}
        sharedCookiesEnabled
        showsHorizontalScrollIndicator={false}
        showsVerticalScrollIndicator={false}
        source={document.source}
        style={[embedStyles.stickerVideoFill, embedStyles.transparentWebView, { opacity: status === 'ready' ? 1 : 0 }]}
        thirdPartyCookiesEnabled={false}
        userAgent={nodeSeekUserAgent}
        testID={`topic-video-sticker-${lease.attemptId}`}
      />
      {status === 'loading' ? (
        <View style={embedStyles.stickerVideoLoading}>
          <ActivityIndicator color={loadingColor} size="small" />
        </View>
      ) : null}
    </>
  );
}

function ForumVideoSticker({
  accessibilityLabel,
  fallbackSrc,
  loadingColor,
  mediaContext,
  nodeSeekUserAgent,
  referrerPolicy,
  src,
  videoStyle
}: {
  accessibilityLabel: string;
  fallbackSrc: string;
  loadingColor: string;
  mediaContext: ForumMediaRequestContext;
  nodeSeekUserAgent?: string;
  referrerPolicy?: MediaReferrerPolicy;
  src: string;
  videoStyle: StyleProp<ViewStyle>;
}) {
  const document = useMemo(
    () => videoStickerBrowserDocument(src, mediaContext.referrer, referrerPolicy),
    [mediaContext.referrer, referrerPolicy, src]
  );
  const source = useMemo(() => {
    const headers = videoStickerRequestHeaders(src, mediaContext, nodeSeekUserAgent, referrerPolicy);
    return headers ? { uri: src, headers } : undefined;
  }, [mediaContext, nodeSeekUserAgent, referrerPolicy, src]);
  const requestIdentity = `video-sticker:${mediaContext.sessionIdentity}:${src}:referrer:${mediaReferrerIdentity(source?.headers)}`;
  return (
    <View
      accessible
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="image"
      pointerEvents="none"
      style={videoStyle}
    >
      {fallbackSrc ? (
        <ManagedTopicMediaImage
          contentFit="contain"
          decorative
          kind="sticker"
          mediaContext={mediaContext}
          nodeSeekMediaUserAgent={nodeSeekUserAgent}
          referrerPolicy={referrerPolicy}
          src={fallbackSrc}
          style={embedStyles.stickerVideoFill}
        />
      ) : null}
      {document ? (
        <ForumVideoStickerPlayback
          key={requestIdentity}
          document={document}
          hasPreview={Boolean(fallbackSrc)}
          loadingColor={loadingColor}
          nativeSource={fallbackSrc && nativeStickerUrl.test(src) ? source : undefined}
          nodeSeekUserAgent={nodeSeekUserAgent}
          requestIdentity={requestIdentity}
        />
      ) : null}
    </View>
  );
}

export function createIframeRenderer({
  htmlRendererStyles,
  mediaSessionIdentity,
  theme,
  webViewBlockMessage
}: {
  htmlRendererStyles: ReturnType<typeof createHtmlRendererStyles>;
  mediaSessionIdentity: string;
  theme: ReaderTheme;
  webViewBlockMessage: string;
}): CustomBlockRenderer {
  const VideoEmbedWebView = ({ embedUrl }: { embedUrl: string }) => {
    const enabled = useTopicBodyPlaybackEnabled();
    const lease = useTopicBodyMediaLease({
      enabled,
      kind: 'video',
      requestIdentity: `iframe:${mediaSessionIdentity}:${embedUrl}`
    });
    const [unmanaged, setUnmanaged] = useState({ attempt: 0, failed: false });
    const standalone = lease.attemptId === 'unmanaged';
    if (enabled && (lease.failure || (standalone && unmanaged.failed))) {
      if (!standalone && !lease.canRetry) {
        return (
          <View style={embedStyles.blockedWebView}>
            <Text style={{ color: theme.muted }}>视频加载失败</Text>
          </View>
        );
      }
      return (
        <Pressable
          accessibilityLabel="视频加载失败，点按重试"
          accessibilityRole="button"
          onPress={standalone ? () => setUnmanaged({ attempt: unmanaged.attempt + 1, failed: false }) : lease.retry}
          style={embedStyles.blockedWebView}
        >
          <Text style={{ color: theme.muted }}>视频加载失败，点按重试</Text>
        </Pressable>
      );
    }
    if (!enabled || !lease.admitted) {
      return <View pointerEvents="none" style={embedStyles.webView} />;
    }
    const fail = () => {
      if (standalone) {
        setUnmanaged((current) => (current.attempt === unmanaged.attempt ? { ...current, failed: true } : current));
      } else {
        lease.settle('error');
      }
    };
    return (
      <AppWebView
        key={standalone ? unmanaged.attempt : lease.attemptId}
        allowsFullscreenVideo
        thirdPartyCookiesEnabled={false}
        domStorageEnabled
        javaScriptEnabled
        javaScriptCanOpenWindowsAutomatically={false}
        onContentProcessDidTerminate={fail}
        onError={fail}
        onHttpError={fail}
        onLoad={() => lease.settle('displayed')}
        onLoadProgress={(event) => lease.progress(event.nativeEvent.progress)}
        onRenderProcessGone={fail}
        onShouldStartLoadWithRequest={(request) => shouldAllowBilibiliWebViewNavigation(request.url)}
        source={{ uri: embedUrl }}
        setSupportMultipleWindows={false}
        style={[embedStyles.webView, embedStyles.transparentWebView]}
        testID={`topic-video-embed-${lease.attemptId}`}
      />
    );
  };

  const VideoEmbedBlock = ({ boundarySpacing, embedUrl }: { boundarySpacing?: ViewStyle; embedUrl: string }) => (
    <View
      style={[embedStyles.videoFrame, { borderColor: theme.line, backgroundColor: theme.surface2 }, boundarySpacing]}
      testID="topic-video-embed-frame"
    >
      {webViewBlockMessage ? (
        <View style={embedStyles.blockedWebView}>
          <Text style={[htmlRendererStyles.inlineForumImageText, { color: theme.muted }]}>{webViewBlockMessage}</Text>
        </View>
      ) : (
        <VideoEmbedWebView key={embedUrl} embedUrl={embedUrl} />
      )}
    </View>
  );

  const IframeRenderer: CustomBlockRenderer = (props) => {
    const boundarySpacing = useContentBoundarySpacing(props.tnode);
    const src = props.tnode.attributes.src || '';
    const embed = nsEmbedFromUrl(src);
    if (embed?.type !== 'bilibili') {
      return null;
    }
    return <VideoEmbedBlock boundarySpacing={boundarySpacing} embedUrl={embed.embedUrl} />;
  };
  return IframeRenderer;
}

export function createContentMediaRenderers({
  htmlRendererStyles,
  mediaContext,
  nodeSeekMediaUserAgent,
  openHtmlLink,
  settings,
  theme
}: {
  htmlRendererStyles: ReturnType<typeof createHtmlRendererStyles>;
  mediaContext: ForumMediaRequestContext;
  nodeSeekMediaUserAgent?: string;
  openHtmlLink: (href: string, event?: { stopPropagation?: () => void }) => void;
  settings: Pick<ReaderSettings, 'fontScale'>;
  theme: ReaderTheme;
}): HtmlRenderers {
  const { sessionIdentity: mediaSessionIdentity } = mediaContext;
  const ForumVideoStickerRenderer: CustomBlockRenderer = (props) => {
    const boundarySpacing = useContentBoundarySpacing(props.tnode);
    const attributes = props.tnode.attributes || {};
    const src = attributes.src || '';
    const fallbackSrc = attributes['data-fallback-src'] || '';
    const label = forumExpressionLabel(attributes.alt, attributes.title);
    const referrerPolicy = normalizeMediaReferrerPolicy(attributes.referrerpolicy);
    const contentWidth = useForumContentWidth();
    const size = inlineForumImageDisplaySize(attributes, settings.fontScale, contentWidth);
    if (!src && !fallbackSrc) return null;
    if (!src || !isVideoStickerUrl(src)) {
      return (
        <ManagedTopicMediaImage
          accessibilityLabel={label}
          contentFit="contain"
          kind="sticker"
          mediaContext={mediaContext}
          nodeSeekMediaUserAgent={nodeSeekMediaUserAgent}
          referrerPolicy={referrerPolicy}
          src={src || fallbackSrc}
          style={[htmlRendererStyles.inlineForumImage, size, boundarySpacing]}
        />
      );
    }
    return (
      <ForumVideoSticker
        key={`${mediaSessionIdentity}:${src}`}
        accessibilityLabel={label}
        fallbackSrc={fallbackSrc}
        loadingColor={theme.primary}
        mediaContext={mediaContext}
        nodeSeekUserAgent={nodeSeekMediaUserAgent}
        referrerPolicy={referrerPolicy}
        src={src}
        videoStyle={[size, embedStyles.inlineVideoSticker, embedStyles.stickerVideoFrame, boundarySpacing]}
      />
    );
  };

  function createPlayerRenderer(kind: 'audio' | 'video'): CustomBlockRenderer {
    return function ForumPlayerRenderer({ tnode }) {
      const boundarySpacing = useContentBoundarySpacing(tnode);
      const attributes = tnode.attributes || {};
      const src = attributes.src;
      if (!src) return null;
      const key = `${mediaSessionIdentity}:${src}`;
      const media = {
        boundarySpacing,
        contentType: attributes['data-stream-type'] === 'hls' ? ('hls' as const) : undefined,
        mediaContext,
        nodeSeekMediaUserAgent,
        referrerPolicy: normalizeMediaReferrerPolicy(attributes.referrerpolicy),
        src,
        theme
      };
      if (kind === 'audio') return <ManagedTopicContentAudio key={key} {...media} />;
      return <ManagedTopicContentVideo key={key} {...media} poster={attributes.poster} />;
    };
  }

  const LinkCardRenderer: CustomBlockRenderer = (props) => {
    const boundarySpacing = useContentBoundarySpacing(props.tnode);
    const attributes = props.tnode.attributes || {};
    const href = attributes.href || '';
    const site = attributes.site || '';
    const title = attributes.title || site || href;
    const description = attributes.description || '';
    const imageSrc = attributes['image-src'] || '';
    const iconSrc = attributes['icon-src'] || '';
    const imageReferrerPolicy = normalizeMediaReferrerPolicy(attributes['image-referrerpolicy']);
    const iconReferrerPolicy = normalizeMediaReferrerPolicy(attributes['icon-referrerpolicy']);
    if (!href) {
      return null;
    }
    return (
      <Pressable
        accessibilityLabel={title}
        accessibilityRole="link"
        style={[embedStyles.linkCard, { backgroundColor: theme.surface, borderColor: theme.line }, boundarySpacing]}
        onPress={(event) => openHtmlLink(href, event)}
      >
        {site || iconSrc ? (
          <View style={embedStyles.linkCardHeader}>
            {iconSrc ? (
              <ManagedTopicMediaImage
                contentFit="contain"
                kind="poster"
                mediaContext={mediaContext}
                nodeSeekMediaUserAgent={nodeSeekMediaUserAgent}
                referrerPolicy={iconReferrerPolicy}
                src={iconSrc}
                style={embedStyles.linkCardIcon}
              />
            ) : null}
            {site ? (
              <Text numberOfLines={1} style={[embedStyles.linkCardSite, { color: theme.muted }]}>
                {site}
              </Text>
            ) : null}
          </View>
        ) : null}
        <View style={embedStyles.linkCardBody}>
          {imageSrc ? (
            <ManagedTopicMediaImage
              contentFit="cover"
              kind="poster"
              mediaContext={mediaContext}
              nodeSeekMediaUserAgent={nodeSeekMediaUserAgent}
              referrerPolicy={imageReferrerPolicy}
              src={imageSrc}
              style={[embedStyles.linkCardThumbnail, { backgroundColor: theme.surface2 }]}
            />
          ) : null}
          <View style={embedStyles.linkCardText}>
            <Text numberOfLines={3} style={[embedStyles.linkCardTitle, { color: theme.primaryStrong }]}>
              {title}
            </Text>
            {description ? (
              <Text numberOfLines={3} style={[embedStyles.linkCardDescription, { color: theme.ink }]}>
                {description}
              </Text>
            ) : null}
          </View>
        </View>
      </Pressable>
    );
  };

  return {
    ...createForumStickerRenderers({
      fontScale: settings.fontScale,
      imageStyle: htmlRendererStyles.inlineForumImage,
      mediaContext,
      nodeSeekMediaUserAgent,
      renderImage: (props) => (
        <ManagedTopicMediaImage
          {...props}
          contentFit="contain"
          kind="sticker"
          mediaContext={mediaContext}
          nodeSeekMediaUserAgent={nodeSeekMediaUserAgent}
        />
      ),
      textStyle: htmlRendererStyles.inlineForumImageText,
      useContentBoundarySpacing
    }),
    [FORUM_AUDIO_TAG]: createPlayerRenderer('audio'),
    [FORUM_LINK_CARD_TAG]: LinkCardRenderer,
    [FORUM_VIDEO_TAG]: createPlayerRenderer('video'),
    [FORUM_VIDEO_STICKER_TAG]: ForumVideoStickerRenderer
  };
}

function videoStickerBrowserDocument(
  src: string,
  referrer?: MediaReferrerContext,
  referrerPolicy?: MediaReferrerPolicy
) {
  try {
    const url = new URL(src);
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      !isNodeSeekHost(url.hostname) ||
      !/^\/static\/image\/sticker\//i.test(url.pathname) ||
      !isVideoStickerUrl(url.toString())
    ) {
      return null;
    }
    let baseUrl = `${url.origin}/`;
    let policy: MediaReferrerPolicy = 'origin';
    if (referrer) {
      policy = 'no-referrer';
      try {
        const documentUrl = new URL(referrer.documentUrl);
        if (documentUrl.protocol === 'http:' || documentUrl.protocol === 'https:') {
          documentUrl.username = '';
          documentUrl.password = '';
          documentUrl.hash = '';
          baseUrl = documentUrl.toString();
          policy =
            normalizeMediaReferrerPolicy(referrerPolicy) ||
            normalizeMediaReferrerPolicy(referrer.documentPolicy) ||
            'strict-origin-when-cross-origin';
        }
      } catch {
        // Keep the media load alive while matching the shared resolver's no-Referer fallback.
      }
    }
    return {
      source: {
        baseUrl,
        html: videoStickerBrowserHtml(url.toString(), url.origin, policy)
      }
    };
  } catch {
    return null;
  }
}

function isVideoStickerBootstrapUrl(value: string, baseUrl: string) {
  const url = String(value || '').trim();
  return /^about:blank$/i.test(url) || url === baseUrl;
}
