import { useMemo } from 'react';
import { Pressable, Text, View } from 'react-native';
import {
  getNativePropsForTNode,
  useInternalRenderer,
  type CustomBlockRenderer,
  type CustomMixedRenderer
} from 'react-native-render-html';
import { isHttpOrHttpsUrl } from '@/platform/media/imageRequestSource';
import { isLinuxDoPacketCover } from '@/domain/forum/linuxDoPacket';
import { normalizeMediaReferrerPolicy } from '@/domain/forum/mediaReferrer';
import {
  isPreviewableImageUrl,
  pictureLinkOpensPreview,
  type OpenImagePreview
} from '@/platform/media/imagePreviewCatalog';
import { parseForumTopicDestination, parseForumUserLink } from '@/domain/forum/links';
import { topicLocationForReply } from '@/domain/forum/topicLocation';
import { fontFamilyValue, lineHeightMultiplier, type ReadingTypography, type ReaderTheme } from '@/ui/theme/tokens';
import type {
  ReplyLocationTarget,
  TopicLocationTarget,
  Topic,
  TopicDetail,
  UserReference
} from '@/domain/forum/models';
import type { HtmlRenderers, HtmlRenderersProps } from './types';
import { createHtmlRendererStyles } from './htmlStyles';
import { buildHtmlRenderingStyles } from '@/ui/content/forumHtmlStyles';
import { useContentBoundarySpacing } from './TopicContentPresentation';
import { FORUM_REPLY_REFERENCE_TAG } from '@/domain/forum/topicContentHtml';
import type { ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import { useForumMediaRequestContext } from '@/platform/media/mediaSessionEpoch';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import { createContentMediaRenderers, createIframeRenderer } from './contentMediaRenderers';
import { createPreviewRenderers, PictureDestinationContext, useImagePreviewPress } from './previewRenderers';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { FORUM_MATH_BLOCK_TAG, FORUM_MATH_INLINE_TAG } from '@/domain/forum/html';
import { useForumContentWidth } from '@/ui/content/ForumContentWidth';
import { createTopicFormulaCache, ForumMath } from './ForumMath';
import { forumMathSource } from './forumMathSource';

export function useHtmlRenderingController({
  mediaSessionIdentity,
  onOpenExternalUrl,
  onOpenImagePreview,
  onOpenTopic,
  onOpenUser,
  nodeSeekMediaUserAgent,
  selectedTopic,
  settings,
  theme,
  topicDetail,
  webViewBlockMessage
}: {
  onOpenExternalUrl: (url: string) => void;
  mediaSessionIdentity: string;
  onOpenImagePreview: OpenImagePreview;
  onOpenTopic: (topic: Topic, location?: TopicLocationTarget) => void | Promise<void>;
  onOpenUser: (user: UserReference) => void | Promise<void>;
  nodeSeekMediaUserAgent?: string;
  selectedTopic: Topic | null;
  settings: ReadingTypography;
  theme: ReaderTheme;
  topicDetail: TopicDetail | null;
  webViewBlockMessage: string;
}) {
  const formulaScope = selectedTopic
    ? `${mediaSessionIdentity}:${selectedTopic.source}:${selectedTopic.id}`
    : undefined;
  const formulaCache = useMemo(
    () => (formulaScope ? createTopicFormulaCache(formulaScope) : undefined),
    [formulaScope]
  );
  const requestContext = useForumMediaRequestContext(selectedTopic?.source);
  const mediaReferrerDocumentUrl = topicDetail?.mediaReferrer?.documentUrl;
  const mediaReferrerDocumentPolicy = topicDetail?.mediaReferrer?.documentPolicy;
  const mediaReferrer = useMemo(
    () =>
      mediaReferrerDocumentUrl !== undefined
        ? {
            documentUrl: mediaReferrerDocumentUrl,
            ...(mediaReferrerDocumentPolicy !== undefined ? { documentPolicy: mediaReferrerDocumentPolicy } : {})
          }
        : undefined,
    [mediaReferrerDocumentPolicy, mediaReferrerDocumentUrl]
  );
  const mediaContext = useMemo<ForumMediaRequestContext>(
    () => ({
      ...requestContext,
      sessionIdentity: mediaSessionIdentity,
      ...(mediaReferrer ? { referrer: mediaReferrer } : {})
    }),
    [mediaReferrer, mediaSessionIdentity, requestContext]
  );
  const { htmlBaseStyle, htmlClassesStyles, htmlIgnoredStyles, htmlTagsStyles } = useMemo(
    () =>
      buildHtmlRenderingStyles({
        enableDiscourseCallouts: isDiscourseSource(mediaContext.contentSource),
        settings,
        theme
      }),
    [mediaContext.contentSource, settings.fontFamily, settings.fontScale, settings.lineHeight, theme]
  );
  const htmlRendererStyles = useMemo(
    () => createHtmlRendererStyles(settings, theme),
    [settings.fontFamily, settings.fontScale, theme]
  );
  const openImagePreview = useLatestCallback(onOpenImagePreview);
  const openHtmlLink = useLatestCallback(
    (href: string, event?: { stopPropagation?: () => void }, explicitTarget?: ReplyLocationTarget) => {
      event?.stopPropagation?.();
      if (isPreviewableImageUrl(href)) {
        openImagePreview(href);
        return;
      }
      const baseUrl = selectedTopic?.url || topicDetail?.url;
      const candidates = [
        ...(selectedTopic ? [selectedTopic] : []),
        ...(topicDetail ? [topicDetail, ...topicDetail.replies.slice(0, 32)] : [])
      ];
      const appUser = parseForumUserLink(href, baseUrl, candidates);
      if (appUser) {
        void onOpenUser(appUser);
        return;
      }
      const destination = parseForumTopicDestination(href, baseUrl);
      if (destination) {
        const location =
          destination.topic.source === 'v2ex' &&
          selectedTopic?.source === 'v2ex' &&
          destination.topic.id === selectedTopic.id &&
          explicitTarget
            ? topicLocationForReply('v2ex', explicitTarget)
            : destination.location;
        void (location ? onOpenTopic(destination.topic, location) : onOpenTopic(destination.topic));
        return;
      }
      if (isHttpOrHttpsUrl(href)) {
        onOpenExternalUrl(href);
      }
    }
  );
  const contentRenderers = useMemo<HtmlRenderers>(() => {
    const BlockquoteRenderer: CustomBlockRenderer = (props) => {
      const boundarySpacing = useContentBoundarySpacing(props.tnode);
      const { InternalRenderer, ...internalRendererProps } = props;
      return (
        <InternalRenderer
          {...internalRendererProps}
          style={boundarySpacing ? { ...props.style, ...boundarySpacing } : props.style}
        />
      );
    };
    const ReplyReferenceRenderer: CustomBlockRenderer = (props) => {
      const attributes = props.tnode.attributes || {};
      const mention = attributes['data-mention'] || '';
      const floor = attributes['data-floor'] || '';
      const floorHref = attributes['data-floor-href'] || '';
      const userHref = attributes['data-user-href'] || '';
      if (!mention && !floor) {
        return null;
      }
      return (
        <View style={htmlRendererStyles.htmlReplyReferenceRow}>
          <Text style={htmlRendererStyles.htmlReplyReferenceLabel}>回复</Text>
          {mention ? (
            <Pressable accessibilityRole="link" disabled={!userHref} onPress={(event) => openHtmlLink(userHref, event)}>
              <Text style={htmlRendererStyles.htmlReplyReferenceMentionText}>{mention}</Text>
            </Pressable>
          ) : null}
          {mention && floor ? <Text style={htmlRendererStyles.htmlReplyReferenceSeparator}>·</Text> : null}
          {floor ? (
            <Pressable
              accessibilityRole="link"
              disabled={!floorHref}
              onPress={(event) => openHtmlLink(floorHref, event)}
            >
              <Text style={htmlRendererStyles.htmlReplyReferenceFloorText}>{floor}</Text>
            </Pressable>
          ) : null}
        </View>
      );
    };
    const ReplyReferenceLinkRenderer: CustomMixedRenderer = (props) => {
      const { Renderer, rendererProps } = useInternalRenderer('a', props);
      const href = props.tnode.attributes.href || '';
      const picture = href ? props.tnode.children.find((child) => child.tagName === 'picture') : undefined;
      const packetImage =
        mediaContext.contentSource === 'linuxdo' && props.tnode.children.length === 1
          ? props.tnode.children.find(
              (child) => child.tagName === 'img' && isLinuxDoPacketCover(child.attributes.src || '')
            )
          : undefined;
      const linkedPicture = picture || packetImage;
      const image = (picture?.children.find((child) => child.tagName === 'img') || packetImage)?.attributes;
      const pictureOpensImage =
        !!image && pictureLinkOpensPreview(href, image, props.tnode.classes.includes('lightbox'));
      const { onPress, ...touchHandlers } = useImagePreviewPress(
        pictureOpensImage
          ? (event) => {
              event?.stopPropagation?.();
              openImagePreview(href, undefined, undefined, normalizeMediaReferrerPolicy(image?.referrerpolicy), href);
            }
          : rendererProps.onPress
      );
      const className = String(props.tnode.attributes?.class || '');
      const isMentionLink = className.split(/\s+/).includes('forum-mention-link');
      const isFloorLink = className.split(/\s+/).includes('forum-floor-link');
      if (!isMentionLink && !isFloorLink) {
        if (linkedPicture || isPreviewableImageUrl(props.tnode.attributes?.href)) {
          let link;
          if (props.tnode.type === 'block') {
            const nativeProps = getNativePropsForTNode({ ...props, onPress: rendererProps.onPress });
            const pictureLabel =
              linkedPicture &&
              props.tnode.children.length === 1 &&
              (props.tnode.attributes['aria-label'] || image?.alt || props.tnode.attributes.title || '打开链接');
            link = (
              <Pressable
                {...nativeProps}
                accessibilityLabel={pictureLabel || nativeProps.accessibilityLabel}
                {...touchHandlers}
                onPress={onPress}
              />
            );
          } else {
            link = (
              <Renderer
                {...rendererProps}
                onPress={onPress}
                textProps={{ ...rendererProps.textProps, ...touchHandlers }}
              />
            );
          }
          return linkedPicture && !pictureOpensImage ? (
            <PictureDestinationContext.Provider value>{link}</PictureDestinationContext.Provider>
          ) : (
            link
          );
        }
        const { InternalRenderer, ...internalRendererProps } = props;
        return <InternalRenderer {...internalRendererProps} />;
      }
      const floor = Number(props.tnode.attributes['data-forum-reply-floor']);
      const author = props.tnode.attributes['data-forum-reply-author'];
      const target =
        isFloorLink &&
        mediaContext.contentSource === 'v2ex' &&
        Number.isSafeInteger(floor) &&
        floor > 0 &&
        author?.trim()
          ? { floor, expectedAuthorUsername: author }
          : undefined;
      const accessibility = {
        accessibilityRole: 'link' as const,
        ...(isFloorLink ? { accessibilityLabel: target ? `定位回复目标，第 ${floor} 楼` : undefined } : {})
      };
      const linkStyle = isFloorLink ? htmlRendererStyles.htmlFloorLink : htmlRendererStyles.htmlMentionLink;
      return (
        <Renderer
          {...rendererProps}
          onPress={(event) => openHtmlLink(href, event, target)}
          textProps={{
            ...rendererProps.textProps,
            ...accessibility,
            style: [rendererProps.textProps.style, linkStyle]
          }}
          viewProps={{ ...rendererProps.viewProps, ...accessibility }}
        />
      );
    };
    const MathBlockRenderer: CustomBlockRenderer = (props) => {
      const boundarySpacing = useContentBoundarySpacing(props.tnode);
      const contentWidth = useForumContentWidth();
      const source = forumMathSource(props.tnode);
      return source ? (
        <ForumMath
          boundarySpacing={boundarySpacing}
          cache={formulaCache}
          color={theme.ink}
          contentWidth={contentWidth}
          display="block"
          fontScale={settings.fontScale}
          source={source}
        />
      ) : null;
    };
    const MathInlineRenderer: CustomMixedRenderer = (props) => {
      const contentWidth = useForumContentWidth();
      const source = forumMathSource(props.tnode);
      return source ? (
        <ForumMath
          cache={formulaCache}
          color={theme.ink}
          contentWidth={contentWidth}
          display="inline"
          fontScale={settings.fontScale}
          source={source}
        />
      ) : null;
    };

    return {
      ...createContentMediaRenderers({
        htmlRendererStyles,
        mediaContext,
        mediaSessionIdentity,
        nodeSeekMediaUserAgent,
        openHtmlLink,
        settings,
        theme
      }),
      ...createPreviewRenderers({
        htmlBaseStyle,
        htmlRendererStyles,
        mediaContext,
        nodeSeekMediaUserAgent,
        onOpenImagePreview: openImagePreview,
        settings,
        theme
      }),
      a: ReplyReferenceLinkRenderer,
      blockquote: BlockquoteRenderer,
      [FORUM_MATH_BLOCK_TAG]: MathBlockRenderer,
      [FORUM_MATH_INLINE_TAG]: MathInlineRenderer,
      [FORUM_REPLY_REFERENCE_TAG]: ReplyReferenceRenderer
    };
  }, [
    formulaCache,
    htmlBaseStyle.lineHeight,
    mediaContext,
    mediaSessionIdentity,
    nodeSeekMediaUserAgent,
    openImagePreview,
    openHtmlLink,
    settings.fontScale,
    htmlRendererStyles.htmlFloorLink,
    htmlRendererStyles.htmlMentionLink,
    htmlRendererStyles.htmlReplyReferenceFloorText,
    htmlRendererStyles.htmlReplyReferenceLabel,
    htmlRendererStyles.htmlReplyReferenceMentionText,
    htmlRendererStyles.htmlReplyReferenceRow,
    htmlRendererStyles.htmlReplyReferenceSeparator,
    htmlRendererStyles.inlineForumImage,
    htmlRendererStyles.inlineForumImageText,
    theme,
    theme.ink,
    theme.line,
    theme.mist,
    theme.muted,
    theme.primary,
    theme.primarySoft,
    theme.primaryStrong,
    theme.surface,
    theme.surface2
  ]);
  const iframeRenderer = useMemo(
    () => createIframeRenderer({ htmlRendererStyles, mediaSessionIdentity, theme, webViewBlockMessage }),
    [htmlRendererStyles.inlineForumImageText, mediaSessionIdentity, theme, webViewBlockMessage]
  );
  const htmlRenderers = useMemo<HtmlRenderers>(
    () => ({ ...contentRenderers, iframe: iframeRenderer }),
    [contentRenderers, iframeRenderer]
  );

  const htmlRenderersProps = useMemo<HtmlRenderersProps>(() => {
    const listRendererProps = {
      enableDynamicMarkerBoxWidth: true,
      markerBoxStyle: {
        paddingRight: Math.round(6 * settings.fontScale)
      },
      markerTextStyle: {
        color: theme.ink,
        fontFamily: fontFamilyValue(settings.fontFamily),
        fontSize: Math.round(16 * settings.fontScale),
        lineHeight: Math.round(16 * settings.fontScale * lineHeightMultiplier(settings.lineHeight))
      }
    };
    return {
      a: {
        onPress: (event, href) => openHtmlLink(href, event)
      },
      img: {
        enableExperimentalPercentWidth: true
      },
      ol: listRendererProps,
      ul: listRendererProps
    };
  }, [openHtmlLink, settings.fontFamily, settings.fontScale, settings.lineHeight, theme.ink]);

  return {
    htmlBaseStyle,
    htmlClassesStyles,
    htmlIgnoredStyles,
    mediaContext,
    htmlRenderers,
    htmlRenderersProps,
    htmlTagsStyles,
    nodeSeekMediaUserAgent
  };
}
