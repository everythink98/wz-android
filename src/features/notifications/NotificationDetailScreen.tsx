import { usePrivateMessageViewport } from './usePrivateMessageViewport';
import { useStartupPageLayout } from '@/ui/navigation/startupPageLayout';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type Ref
} from 'react';
import {
  Image,
  PixelRatio,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ScrollViewInstance
} from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { ChevronDown, FileText, MessageSquare, SquarePen } from 'lucide-react-native';
import RenderHTML, {
  HTMLContentModel,
  HTMLElementModel,
  useIMGElementProps,
  type CustomBlockRenderer,
  type CustomTextualRenderer
} from 'react-native-render-html';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { sourceCatalog, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { parseForumTopicDestination } from '@/domain/forum/links';
import type { TopicLocationTarget, Topic, UserReference } from '@/domain/forum/models';
import type { ForumNotification, NotificationDetail } from '@/domain/notifications/models';
import type {
  ComposerSnapshot,
  ComposerSubmissionSettlement,
  PendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import { recordUserInteraction } from '@/platform/network/userPresence';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { Avatar } from '@/ui/avatar/Avatar';
import { AppButton, FloatingIconButton } from '@/ui/controls/ButtonControls';
import { LoadingState } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { readerRadii, type ReaderStyleSettings, type ReaderTheme } from '@/ui/theme/tokens';
import { formatNotificationTime, notificationActionText, notificationTimeText } from './notificationPresentation';
import { createNotificationStyles } from './styles';
import { MessageReplyComposerSheet } from './MessageReplyComposerSheet';
import type { UploadProgressEvent } from '@/platform/network/request';
import { createComposerDismissal } from '@/ui/sheets/composerDismissal';
import type { ComposerCloseRequest } from '@/ui/sheets/useComposerDismissal';
import type { LinuxDoTemplate } from '@/domain/forum/topicComposer';
import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';
import {
  INLINE_FORUM_IMAGE_TAG,
  isInlineForumImage,
  normalizeForumStickerMediaHtml
} from '@/domain/forum/forumContentMedia';
import { normalizeMediaReferrerPolicy } from '@/domain/forum/mediaReferrer';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import { compatibleImageRequestIdentity } from '@/platform/media/compatibleImageSources';
import {
  cachedImageDisplayDimensions,
  rememberImageDisplayDimensions,
  type CachedImageDimensions
} from '@/platform/media/imageDisplayDimensions';
import { inlineForumImageAlignmentStyle, inlineForumImageAttachmentSize } from '@/platform/media/inlineMedia';
import { useForumMediaRequestContext } from '@/platform/media/mediaSessionEpoch';
import type { ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import {
  imagePreviewListFromCatalog,
  isPreviewableImageUrl,
  prepareImagePreviewCatalog,
  projectImagePreviewCatalog,
  selectImageDisplaySource,
  type ImagePreviewList,
  type OpenImagePreview
} from '@/platform/media/imagePreviewCatalog';
import { ImagePreviewModal } from '@/ui/media/ImagePreviewModal';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { notificationImageOriginalSource, notificationImagePreviewDescriptors } from './notificationImagePreview';
import { createForumStickerRenderers } from '@/ui/content/ForumStickerContent';
import { FORUM_STICKER_ELEMENT_MODELS } from '@/ui/content/forumStickerElementModels';
import { createConversationAutoScrollController } from './conversationAutoScroll';
import { FORUM_AUDIO_TAG } from '@/domain/forum/html';
import { buildHtmlRenderingStyles, HTML_ALLOWED_INLINE_STYLES, useForumHtmlFonts } from '@/ui/content/forumHtmlStyles';
import { DiscoursePolicyPanel } from '@/ui/content/DiscoursePolicyPanel';
import { NotificationContactTitle } from './NotificationContactTitle';
import { NotificationEmptyState } from './NotificationEmptyState';

const NOTIFICATION_HTML_VISITORS: ComponentProps<typeof RenderHTML>['domVisitors'] = {
  onElement(element) {
    if (element.name === 'img' && isInlineForumImage(element.attribs)) element.name = INLINE_FORUM_IMAGE_TAG;
  }
};

const NOTIFICATION_HTML_ELEMENT_MODELS = {
  ...FORUM_STICKER_ELEMENT_MODELS,
  [INLINE_FORUM_IMAGE_TAG]: HTMLElementModel.fromCustomModel({
    tagName: INLINE_FORUM_IMAGE_TAG,
    contentModel: HTMLContentModel.textual,
    isOpaque: true
  }),
  [FORUM_AUDIO_TAG]: HTMLElementModel.fromCustomModel({
    tagName: FORUM_AUDIO_TAG,
    contentModel: HTMLContentModel.mixed,
    isOpaque: false
  })
};

function notificationHtmlStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  return buildHtmlRenderingStyles({ settings, theme });
}
function discourseNotificationHtmlStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  return buildHtmlRenderingStyles({ settings, theme, enableDiscourseCallouts: true });
}

const DetailHtml = memo(function DetailHtml({
  contentWidth,
  html,
  message = false,
  source,
  mediaContext,
  onOpenImagePreview,
  onOpenExternalUrl,
  onOpenTopic
}: {
  contentWidth: number;
  html: string;
  message?: boolean;
  source: NotificationSource;
  mediaContext: ForumMediaRequestContext;
  onOpenImagePreview: OpenImagePreview;
  onOpenExternalUrl: (url: string) => void;
  onOpenTopic: (topic: Topic, location?: TopicLocationTarget) => void;
}) {
  const { settings, styles, theme } = useReaderThemeStyles(createNotificationStyles);
  const renderableHtml = useMemo(() => normalizeForumStickerMediaHtml(html), [html]);
  const forumHtmlFonts = useForumHtmlFonts(settings.fontFamily);
  const {
    styles: { htmlTagsStyles, htmlClassesStyles, htmlIgnoredStyles }
  } = useReaderThemeStyles(source === 'linuxdo' ? discourseNotificationHtmlStyles : notificationHtmlStyles);
  const tagsStyles = useMemo(
    () => ({
      ...htmlTagsStyles,
      ...(message
        ? {
            p: { ...htmlTagsStyles.p, marginBottom: 6 },
            img: { ...htmlTagsStyles.img, borderRadius: 8, marginTop: 4, marginBottom: 4 }
          }
        : {}),
      a: styles.detailLink
    }),
    [htmlTagsStyles, message, styles.detailLink]
  );
  const bodyStyle = message ? styles.messageBody : styles.detailBody;
  const documentUrl = mediaContext.referrer?.documentUrl;
  const onPressHtmlLink = useCallback(
    (event: { stopPropagation?: () => void }, href: string) => {
      if (isPreviewableImageUrl(href)) {
        event.stopPropagation?.();
        onOpenImagePreview(href);
        return;
      }
      const destination = parseForumTopicDestination(href, documentUrl);
      if (!destination) {
        onOpenExternalUrl(href);
        return;
      }
      event.stopPropagation?.();
      if (destination.location) onOpenTopic(destination.topic, destination.location);
      else onOpenTopic(destination.topic);
    },
    [documentUrl, onOpenExternalUrl, onOpenImagePreview, onOpenTopic]
  );
  const renderers = useMemo(() => {
    const PreviewImageRenderer: CustomBlockRenderer = (props) => {
      const imageProps = useIMGElementProps(props);
      const attributes = props.tnode.attributes;
      const display = selectImageDisplaySource(attributes, contentWidth, PixelRatio.get());
      const src = display?.uri || imageProps.source.uri || '';
      const referrerPolicy = normalizeMediaReferrerPolicy(attributes.referrerpolicy);
      const imageSource = {
        ...imageSourceFromUrl(src, { baseSource: imageProps.source, mediaContext, referrerPolicy }),
        uri: src
      };
      const identity = compatibleImageRequestIdentity(imageSource);
      const currentIdentityRef = useCommittedRef(identity);
      const [loaded, setLoaded] = useState<{ identity: string; dimensions: CachedImageDimensions } | undefined>();
      const [failedIdentity, setFailedIdentity] = useState('');
      const imageStyle = StyleSheet.flatten(imageProps.style);
      const authoredWidth = typeof imageStyle?.width === 'number' ? imageStyle.width : Number(imageProps.width) || 0;
      const authoredHeight =
        typeof imageStyle?.height === 'number' ? imageStyle.height : Number(imageProps.height) || 0;
      const declaredWidth = Number.isFinite(authoredWidth) && authoredWidth > 0 ? authoredWidth : 0;
      const declaredHeight = Number.isFinite(authoredHeight) && authoredHeight > 0 ? authoredHeight : 0;
      const natural = (loaded?.identity === identity ? loaded.dimensions : cachedImageDisplayDimensions(identity)) || {
        width: declaredWidth || contentWidth,
        height: declaredHeight || (declaredWidth || contentWidth) * 0.75
      };
      const ratio =
        declaredWidth > 0 && declaredHeight > 0 ? declaredWidth / declaredHeight : natural.width / natural.height;
      const width = Math.max(
        1,
        Math.min(
          contentWidth,
          declaredWidth || (declaredHeight ? declaredHeight * ratio : natural.width),
          message ? 320 * ratio : Infinity
        )
      );
      const size = { width, height: width / ratio };
      const label = attributes.alt || attributes.title || '图片';
      const isPendingPlaceholder = loaded?.identity !== identity && failedIdentity !== identity;
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`预览图片：${label}`}
          style={[
            imageProps.style,
            size,
            { overflow: 'hidden' },
            isPendingPlaceholder && { backgroundColor: theme.surface2, borderRadius: readerRadii.content }
          ]}
          onPress={(event) => {
            event.stopPropagation();
            let ancestor = props.tnode.parent;
            while (ancestor && (ancestor.tagName !== 'a' || !ancestor.hasClass('lightbox'))) ancestor = ancestor.parent;
            const original = notificationImageOriginalSource(
              attributes,
              ancestor?.attributes.href,
              mediaContext.referrer?.documentUrl
            );
            onOpenImagePreview(src, undefined, undefined, referrerPolicy, original === src ? undefined : original);
          }}
        >
          {failedIdentity === identity ? (
            <Text style={bodyStyle}>图片加载失败：{label}</Text>
          ) : (
            <ExpoImage
              key={identity}
              accessibilityLabel={label}
              accessibilityRole="image"
              contentFit="contain"
              source={imageSource}
              recyclingKey={identity}
              style={size}
              onLoad={(event) => {
                if (currentIdentityRef.current !== identity) return;
                const { width, height } = event.source;
                if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
                const dimensions = { width, height };
                rememberImageDisplayDimensions(identity, dimensions);
                setLoaded({ identity, dimensions });
              }}
              onError={() => {
                if (currentIdentityRef.current === identity) setFailedIdentity(identity);
              }}
            />
          )}
        </Pressable>
      );
    };
    const InlineImageRenderer: CustomTextualRenderer = ({ tnode }) => {
      const attributes = tnode.attributes;
      const src = attributes.src || '';
      const identity = `${mediaContext.sessionIdentity}:${src}`;
      const [failedSource, setFailedSource] = useState('');
      const label = attributes.alt || attributes.title || '表情';
      if (!src || failedSource === identity) return <Text style={tnode.styles.nativeTextFlow}>{label}</Text>;
      const size = inlineForumImageAttachmentSize(attributes, settings.fontScale, contentWidth);
      return (
        <View style={[size, inlineForumImageAlignmentStyle(attributes, settings.fontScale, bodyStyle.lineHeight)]}>
          <Image
            accessibilityLabel={label}
            resizeMode="contain"
            source={imageSourceFromUrl(src, {
              mediaContext,
              referrerPolicy: normalizeMediaReferrerPolicy(attributes.referrerpolicy)
            })}
            style={size}
            onError={() => setFailedSource(identity)}
          />
        </View>
      );
    };
    const YaohuoNoticeActionsRenderer: CustomBlockRenderer = (props) => {
      const { TDefaultRenderer, tnode } = props;
      if (!tnode.hasClass('notice-card-actions')) return <TDefaultRenderer {...props} />;

      const content = tnode.children[0];
      const links =
        tnode.children.length === 1 && content.type === 'phrasing' && content.tagName === null
          ? content.children
          : tnode.children;
      const actions: { label: string; href: string; reply: boolean }[] = [];
      for (const child of links) {
        if (child.type !== 'text') return <TDefaultRenderer {...props} />;
        const label = child.data.trim();
        if (!child.tagName && !label) continue;
        if (child.tagName !== 'a') return <TDefaultRenderer {...props} />;
        if (label !== '查看帖子' && label !== '查看回复') return <TDefaultRenderer {...props} />;
        const href = child.attributes.href;
        if (!href) return <TDefaultRenderer {...props} />;
        const reply = label === '查看回复';
        const destination = parseForumTopicDestination(href, documentUrl);
        if (
          destination?.topic.source !== 'yaohuo' ||
          (reply ? destination.location?.kind !== 'reply' : destination.location) ||
          actions.some((action) => action.label === label)
        )
          return <TDefaultRenderer {...props} />;
        actions.push({ label, href, reply });
      }
      if (!actions.length) return <TDefaultRenderer {...props} />;

      return (
        <View style={styles.noticeActions} testID="notification-notice-actions">
          {actions.map(({ label, href, reply }) => {
            const Icon = reply ? MessageSquare : FileText;
            return (
              <Pressable
                key={label}
                accessibilityRole="link"
                accessibilityLabel={label}
                style={styles.noticeActionTarget}
                testID={reply ? 'notification-notice-action-reply' : 'notification-notice-action-post'}
                onPress={(event) => {
                  recordUserInteraction();
                  onPressHtmlLink(event, href);
                }}
              >
                <View style={[styles.noticeAction, reply && styles.noticeReplyAction]}>
                  <Icon
                    accessible={false}
                    size={14}
                    color={reply ? styles.noticeReplyActionLabel.color : styles.noticeActionLabel.color}
                  />
                  <Text style={[styles.noticeActionLabel, reply && styles.noticeReplyActionLabel]}>{label}</Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      );
    };
    return {
      ...createForumStickerRenderers({
        fontScale: settings.fontScale,
        mediaContext,
        textStyle: bodyStyle,
        renderImage: (props) => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`预览图片：${props.accessibilityLabel || '贴纸'}`}
            onPress={(event) => {
              event.stopPropagation();
              onOpenImagePreview(props.src, undefined, undefined, props.referrerPolicy);
            }}
          >
            <ExpoImage
              {...props}
              source={imageSourceFromUrl(props.src, { mediaContext, referrerPolicy: props.referrerPolicy })}
              contentFit="contain"
            />
          </Pressable>
        )
      }),
      ...(source === 'yaohuo' ? { div: YaohuoNoticeActionsRenderer } : {}),
      img: PreviewImageRenderer,
      [INLINE_FORUM_IMAGE_TAG]: InlineImageRenderer
    };
  }, [
    bodyStyle,
    contentWidth,
    documentUrl,
    mediaContext,
    message,
    onOpenImagePreview,
    onPressHtmlLink,
    settings.fontScale,
    source,
    styles,
    theme.surface2
  ]);
  const renderersProps = useMemo(() => ({ a: { onPress: onPressHtmlLink } }), [onPressHtmlLink]);
  return (
    <RenderHTML
      baseStyle={bodyStyle}
      allowedStyles={HTML_ALLOWED_INLINE_STYLES}
      classesStyles={htmlClassesStyles}
      contentWidth={contentWidth}
      customHTMLElementModels={NOTIFICATION_HTML_ELEMENT_MODELS}
      domVisitors={NOTIFICATION_HTML_VISITORS}
      emSize={bodyStyle.fontSize}
      enableUserAgentStyles
      enableCSSInlineProcessing
      ignoredStyles={htmlIgnoredStyles}
      renderers={renderers}
      renderersProps={renderersProps}
      source={{ html: renderableHtml, baseUrl: documentUrl }}
      tagsStyles={tagsStyles}
      {...forumHtmlFonts}
    />
  );
});

export function NotificationDetailScreen({
  actorUser,
  actorInHeader = false,
  canOpenTopic = false,
  canRetry = true,
  retryLabel = '重试',
  contentWidth,
  detail,
  discourseEmojiUrls,
  error,
  loading,
  markMessage,
  markBusy = false,
  onRetryMark,
  onPrivateVisiblePosts,
  privateReadActive = true,
  nodeSeekMemberId,
  replyBusy = false,
  replyUploading = false,
  replyUploadProgress,
  onCancelReplyUpload,
  replyCloseRequestRef,
  pendingReplyTarget,
  replySessionEpoch,
  replyContent = '',
  replyPendingNodeSeekPolls = [],
  replyError,
  replyStatus,
  pendingReplyImageMarkup,
  replyVisible = false,
  historyBusy = false,
  historyError,
  onLoadEarlierMessages,
  onLoadLaterMessages,
  onResetMessageHistory,
  policyBusy = false,
  policyDisabled = false,
  policyError,
  policyStatus,
  routeActive = true,
  topicReplyAction = false,
  openTopicLabel,
  onOpenExternalUrl,
  onOpenTopic,
  onOpenActor,
  onSetPolicyAcceptance,
  onOpenReply = () => undefined,
  onBackAfterReplyClose,
  onReplyClose = () => undefined,
  onReplyContentChange = () => undefined,
  onReplySnapshot,
  onRetry,
  onSubmitReply = () => undefined,
  onLoadLinuxDoPollCapabilities,
  onResolveLinuxDoUpload,
  onLoadLinuxDoTemplates,
  onUseLinuxDoTemplate,
  onUploadReplyImage,
  onInsertPendingReplyImage,
  onDismissPendingReplyImage
}: {
  actorUser?: UserReference;
  actorInHeader?: boolean;
  canOpenTopic?: boolean;
  canRetry?: boolean;
  retryLabel?: string;
  contentWidth: number;
  detail?: NotificationDetail;
  discourseEmojiUrls?: DiscourseEmojiUrlMap;
  error?: string;
  loading: boolean;
  markMessage?: string;
  markBusy?: boolean;
  onRetryMark?: () => void;
  onPrivateVisiblePosts?: (floors: readonly number[]) => void;
  privateReadActive?: boolean;
  nodeSeekMemberId?: string;
  replyBusy?: boolean;
  replyUploading?: boolean;
  replyUploadProgress?: UploadProgressEvent;
  onCancelReplyUpload?: () => void;
  replyCloseRequestRef?: Ref<ComposerCloseRequest>;
  pendingReplyTarget?: {
    id: string;
    source: ForumNotification['source'];
    format: 'markdown' | 'plain-text';
    disabledReason: string;
    maxLength?: number;
  };
  replySessionEpoch?: number;
  replyContent?: string;
  replyPendingNodeSeekPolls?: PendingNodeSeekPoll[];
  replyError?: string;
  replyStatus?: string;
  pendingReplyImageMarkup?: string | null;
  replyVisible?: boolean;
  historyBusy?: boolean;
  historyError?: string;
  onLoadEarlierMessages?: () => void;
  onLoadLaterMessages?: () => void;
  onResetMessageHistory?: () => void;
  policyBusy?: boolean;
  policyDisabled?: boolean;
  policyError?: string;
  policyStatus?: string;
  routeActive?: boolean;
  topicReplyAction?: boolean;
  openTopicLabel?: string;
  onOpenExternalUrl: (url: string) => void;
  onOpenTopic: (topic?: Topic, location?: TopicLocationTarget) => void;
  onOpenActor?: (user: UserReference) => void;
  onSetPolicyAcceptance?: (accepted: boolean) => void;
  onOpenReply?: () => void;
  onBackAfterReplyClose?: () => void;
  onReplyClose?: () => void;
  onReplyContentChange?: (content: string) => void;
  onReplySnapshot?: (snapshot: ComposerSnapshot) => void;
  onRetry: () => void;
  onSubmitReply?: (snapshot?: ComposerSnapshot, settleSubmission?: ComposerSubmissionSettlement) => unknown;
  onLoadLinuxDoPollCapabilities?: () => Promise<LinuxDoPollCapabilities>;
  onResolveLinuxDoUpload?: (shortUrl: string) => Promise<string>;
  onLoadLinuxDoTemplates?: () => Promise<LinuxDoTemplate[]>;
  onUseLinuxDoTemplate?: (id: string) => Promise<void>;
  onUploadReplyImage?: (selection?: { start: number; end: number }) => unknown;
  onInsertPendingReplyImage?: (selection?: { start: number; end: number }) => unknown;
  onDismissPendingReplyImage?: () => void;
}) {
  const [replyDismissal] = useState(createComposerDismissal);
  const onPageLayout = useStartupPageLayout();
  const { styles, theme } = useReaderThemeStyles(createNotificationStyles);
  const insets = useSafeAreaInsets();
  const scrollRef = useRef<ScrollViewInstance>(null);
  const conversationIdentity = detail ? `${detail.notification.source}:${detail.notification.id}` : '';
  const sessionMediaContext = useForumMediaRequestContext(detail?.notification.source);
  const target = detail?.notification.target;
  const documentUrl =
    detail?.topic?.url ||
    (target && 'url' in target ? target.url : detail ? sourceCatalog[detail.notification.source].baseUrl : '');
  const mediaContext = useMemo(
    () => ({ ...sessionMediaContext, referrer: { documentUrl } }),
    [documentUrl, sessionMediaContext]
  );
  const previewScope = `${conversationIdentity}:${mediaContext.sessionIdentity}`;
  const [imagePreview, setImagePreview] = useState<{ scope: string; gallery: ImagePreviewList } | null>(null);
  const automaticScrollAllowed = routeActive && imagePreview?.scope !== previewScope;
  const automaticScrollAllowedRef = useCommittedRef(automaticScrollAllowed);
  const imageCatalog = useMemo(
    () =>
      projectImagePreviewCatalog(
        prepareImagePreviewCatalog(
          notificationImagePreviewDescriptors(detail, documentUrl),
          contentWidth,
          PixelRatio.get()
        ),
        mediaContext
      ),
    [contentWidth, detail, documentUrl, mediaContext]
  );
  const openImagePreview: OpenImagePreview = useLatestCallback<Parameters<OpenImagePreview>, void>(
    (url, displaySize, _poster, referrerPolicy, original) => {
      if (!routeActive || !detail) return;
      const gallery = imagePreviewListFromCatalog(
        imageCatalog,
        url,
        detail.notification.source,
        displaySize,
        referrerPolicy,
        original
      );
      if (gallery.items.length) setImagePreview({ scope: previewScope, gallery });
    }
  );
  useEffect(() => {
    setImagePreview(null);
  }, [previewScope, routeActive]);
  const [conversationAutoScroll] = useState(createConversationAutoScrollController);
  useLayoutEffect(
    () => conversationAutoScroll.cancelPendingFollow,
    [automaticScrollAllowed, conversationAutoScroll, previewScope]
  );
  const [showLatestMessage, setShowLatestMessage] = useState(false);
  useEffect(() => {
    conversationAutoScroll.reset();
    setShowLatestMessage(false);
  }, [conversationAutoScroll, conversationIdentity]);
  const messages = detail?.messages;
  const { messageLayout, viewportHeight, scroll, layoutChanged } = usePrivateMessageViewport(
    messages,
    onPrivateVisiblePosts,
    privateReadActive && routeActive && !replyVisible && !imagePreview,
    replySessionEpoch
  );
  const messageSource = detail?.notification.source;
  const systemTimeline = Boolean(
    messages && detail?.notification.kind === 'system' && detail.notification.target.type !== 'chat-channel'
  );
  const messageAnchorId = detail?.messageAnchorId;
  const messageAnchorScope = messageAnchorId ? `${previewScope}:${messageAnchorId}` : undefined;
  const messageAnchorLayout = useRef<{ scope: string; y: number } | undefined>(undefined);
  const handledMessageAnchor = useRef<string | undefined>(undefined);
  const positionMessageAnchor = useLatestCallback(() => {
    const layout = messageAnchorLayout.current;
    const scroll = scrollRef.current;
    if (
      !layout ||
      layout.scope !== messageAnchorScope ||
      handledMessageAnchor.current === layout.scope ||
      !automaticScrollAllowedRef.current ||
      !scroll
    )
      return;
    handledMessageAnchor.current = layout.scope;
    conversationAutoScroll.userScrolled();
    scroll.scrollTo({ y: Math.max(0, layout.y - 12), animated: false });
  });
  useEffect(() => {
    if (routeActive && messageAnchorScope) requestAnimationFrame(positionMessageAnchor);
  }, [messageAnchorScope, positionMessageAnchor, routeActive]);
  const conversationKey = useMemo(() => messages?.map((message) => message.id).join(':') || '', [messages]);
  const messageRows = useMemo(() => {
    if (!messageSource) return undefined;
    return messages?.map((message) => {
      const mine = message.mine === true;
      const other = message.mine === false;
      const unknown = message.mine === undefined;
      const attribution = unknown && message.author !== '发送者未知' ? '归属未知' : undefined;
      const time = message.createdAt ? formatNotificationTime(message.createdAt) : undefined;
      return (
        <View
          key={message.id}
          testID={`notification-message-${message.id}`}
          onLayout={
            onPrivateVisiblePosts || (message.id === messageAnchorId && messageAnchorScope)
              ? ({ nativeEvent: { layout } }) => {
                  if (onPrivateVisiblePosts) messageLayout(message.id, layout);
                  if (message.id === messageAnchorId && messageAnchorScope) {
                    messageAnchorLayout.current = { scope: messageAnchorScope, y: layout.y };
                    requestAnimationFrame(positionMessageAnchor);
                  }
                }
              : undefined
          }
          style={[styles.messageRow, mine && styles.messageRowMine, other && styles.messageRowOther]}
        >
          <View
            accessible={unknown}
            accessibilityLabel={unknown ? [message.author, attribution, time].filter(Boolean).join('，') : undefined}
            style={[styles.messageMetaRow, mine && styles.messageMetaMine, unknown && styles.messageMetaUnknown]}
          >
            <Text style={styles.messageAuthor} numberOfLines={1}>
              {message.author}
            </Text>
            {attribution ? <Text style={styles.messageMetaText}>{attribution}</Text> : null}
            {time ? <Text style={styles.messageMetaText}>{time}</Text> : null}
          </View>
          <View
            style={[
              styles.messageBubble,
              mine && styles.messageBubbleMine,
              other && styles.messageBubbleOther,
              message.id === messageAnchorId && styles.messageBubbleAnchor
            ]}
          >
            {message.contentHtml ? (
              <DetailHtml
                message={!systemTimeline}
                contentWidth={systemTimeline ? contentWidth - 56 : Math.round(contentWidth * 0.72)}
                html={message.contentHtml}
                source={messageSource}
                mediaContext={mediaContext}
                onOpenImagePreview={openImagePreview}
                onOpenExternalUrl={onOpenExternalUrl}
                onOpenTopic={onOpenTopic}
              />
            ) : null}
            {message.contentText ? (
              <Text selectable style={styles.messageBody}>
                {message.contentText}
              </Text>
            ) : null}
          </View>
        </View>
      );
    });
  }, [
    contentWidth,
    mediaContext,
    messages,
    messageLayout,
    messageAnchorId,
    messageAnchorScope,
    messageSource,
    onOpenExternalUrl,
    onOpenTopic,
    onPrivateVisiblePosts,
    openImagePreview,
    positionMessageAnchor,
    styles,
    systemTimeline
  ]);
  const dockSafeAreaStyle = { paddingBottom: Math.max(9, insets.bottom + 9) };
  const replyToTopic =
    topicReplyAction || detail?.notification.kind === 'mention' || detail?.notification.kind === 'reply';
  const composerTarget = detail
    ? detail.reply && { ...detail.reply, id: detail.notification.id, source: detail.notification.source }
    : pendingReplyTarget;
  const composerSheet = composerTarget ? (
    <MessageReplyComposerSheet
      key="message-composer"
      editorEpoch={replySessionEpoch}
      busy={replyBusy}
      uploadingImage={replyUploading}
      uploadProgress={replyUploadProgress}
      onCancelUpload={onCancelReplyUpload}
      closeRequestRef={replyCloseRequestRef}
      content={replyContent}
      conversationId={composerTarget.id}
      dismissal={replyDismissal}
      disabledReason={composerTarget.disabledReason}
      discourseEmojiUrls={discourseEmojiUrls}
      error={replyError}
      format={composerTarget.format}
      maxLength={composerTarget.maxLength}
      nodeSeekMemberId={nodeSeekMemberId}
      pendingNodeSeekPolls={replyPendingNodeSeekPolls}
      routeActive={routeActive}
      source={composerTarget.source}
      status={replyStatus}
      pendingImageMarkup={pendingReplyImageMarkup}
      visible={replyVisible}
      onBackAfterClose={onBackAfterReplyClose}
      onChangeContent={onReplyContentChange}
      onClose={onReplyClose}
      onSnapshot={onReplySnapshot}
      onSubmit={onSubmitReply}
      onLoadLinuxDoPollCapabilities={onLoadLinuxDoPollCapabilities}
      onResolveLinuxDoUpload={onResolveLinuxDoUpload}
      onLoadLinuxDoTemplates={onLoadLinuxDoTemplates}
      onUseLinuxDoTemplate={onUseLinuxDoTemplate}
      onUploadImage={
        composerTarget.format === 'markdown' ||
        (composerTarget.source === 'yaohuo' && composerTarget.format === 'plain-text')
          ? onUploadReplyImage
          : undefined
      }
      onInsertPendingImage={
        composerTarget.source === 'yaohuo' && composerTarget.format === 'plain-text'
          ? onInsertPendingReplyImage
          : undefined
      }
      onDismissPendingImage={
        composerTarget.source === 'yaohuo' && composerTarget.format === 'plain-text'
          ? onDismissPendingReplyImage
          : undefined
      }
    />
  ) : null;
  if (loading && !detail) {
    return (
      <View style={[styles.screen, styles.centeredState]} onLayout={onPageLayout}>
        <LoadingState text="加载中" />
        {composerSheet}
      </View>
    );
  }
  if (!detail) {
    return (
      <View style={styles.screen} onLayout={onPageLayout}>
        <NotificationEmptyState
          title="详情暂不可用"
          text={error || '请稍后重试。'}
          action={
            canOpenTopic
              ? { label: openTopicLabel ?? (replyToTopic ? '前往主题回复' : '查看完整主题'), run: () => onOpenTopic() }
              : canRetry
                ? { label: retryLabel, run: onRetry }
                : undefined
          }
          secondaryAction={canOpenTopic && canRetry ? { label: retryLabel, run: onRetry } : undefined}
        />
        {composerSheet}
      </View>
    );
  }
  const item = detail.notification;
  const detailHtmlProps = {
    source: item.source,
    mediaContext,
    onOpenImagePreview: openImagePreview,
    onOpenExternalUrl,
    onOpenTopic
  };
  const conversation = Boolean(detail.messages);
  const chatConversation = item.target.type === 'chat-channel';
  const anchoredHistory = detail.messageHistory?.newerCursor !== undefined;
  const newerCursor = detail.messageHistory?.newerCursor;
  const emptyConversation = (item.source === 'nodeseek' || chatConversation) && detail.messages?.length === 0;
  const readOnlyText =
    item.target.type === 'chat-thread'
      ? '此通知仅显示摘要。请前往原站查看讨论串或回复。'
      : item.kind === 'system'
        ? '系统通知由原站提供为只读。'
        : '原站没有为这条通知提供可回复的会话或主题。';
  const hasDraft = Boolean(replyContent.trim());
  return (
    <View style={styles.screen} onLayout={onPageLayout}>
      <View style={styles.detailViewport}>
        <ScrollView
          overScrollMode="never"
          ref={scrollRef}
          testID="notification-detail-scroll"
          style={[styles.screen, conversation ? styles.conversationScreen : styles.documentScreen]}
          contentContainerStyle={conversation ? styles.conversationContent : styles.detailContent}
          keyboardShouldPersistTaps="handled"
          maintainVisibleContentPosition={conversation ? { minIndexForVisible: 2 } : undefined}
          onLayout={
            onPrivateVisiblePosts
              ? ({ nativeEvent }) => {
                  viewportHeight(nativeEvent.layout.height);
                }
              : undefined
          }
          onContentSizeChange={() => {
            if (onPrivateVisiblePosts) layoutChanged();
            if (!automaticScrollAllowedRef.current) return;
            const follow = conversationAutoScroll.requestFollow(conversationKey);
            if (!follow) return;
            if (messageAnchorScope && handledMessageAnchor.current !== messageAnchorScope) {
              conversationAutoScroll.cancelPendingFollow();
              requestAnimationFrame(positionMessageAnchor);
              return;
            }
            requestAnimationFrame(() => {
              if (follow() && automaticScrollAllowedRef.current) scrollRef.current?.scrollToEnd({ animated: false });
            });
          }}
          onScrollBeginDrag={() => {
            if (conversation) {
              if (messageAnchorScope) handledMessageAnchor.current = messageAnchorScope;
              conversationAutoScroll.userScrolled();
            }
          }}
          scrollEventThrottle={32}
          onScroll={({ nativeEvent }) => {
            if (onPrivateVisiblePosts) {
              scroll(nativeEvent.contentOffset.y, nativeEvent.layoutMeasurement.height);
            }
            if (!conversation || !conversationAutoScroll.observesViewport()) return;
            const distance =
              nativeEvent.contentSize.height - nativeEvent.layoutMeasurement.height - nativeEvent.contentOffset.y;
            conversationAutoScroll.viewportChanged(distance);
            setShowLatestMessage(distance > 80);
          }}
        >
          <View key="header" collapsable={false} style={styles.detailHeaderContent}>
            {conversation ? (
              <View style={styles.conversationContext}>
                <Text style={styles.conversationContextText}>
                  {sourceCatalog[item.source].label} ·{' '}
                  {chatConversation ? '聊天室' : systemTimeline ? '系统通知' : '私信会话'}
                  {item.createdAt || item.displayTime ? ` · ${notificationTimeText(item)}` : ''}
                </Text>
                {canOpenTopic ? (
                  <AppButton tiny variant="ghost" label="查看完整主题" onPress={() => onOpenTopic()} />
                ) : null}
              </View>
            ) : (
              <View style={styles.detailHeader}>
                <Text style={styles.detailTitle} accessibilityRole="header">
                  {detail.title}
                </Text>
                <Pressable
                  style={styles.detailActorRow}
                  accessible={Boolean(actorUser && onOpenActor)}
                  accessibilityRole={actorUser && onOpenActor ? 'button' : undefined}
                  accessibilityLabel={actorUser ? `查看 ${item.actor.name} 的主页` : undefined}
                  disabled={!actorUser || !onOpenActor}
                  onPress={() => {
                    if (actorUser) onOpenActor?.(actorUser);
                  }}
                >
                  <Avatar contentSource={item.source} small name={item.actor.name} uri={item.actor.avatarUrl} />
                  <View style={styles.detailActorBody}>
                    <Text style={styles.detailActorName}>
                      {item.actor.name}{' '}
                      <Text style={styles.actionText}>{notificationActionText(item.kind, item.target)}</Text>
                    </Text>
                    <Text style={styles.detailMeta}>
                      {sourceCatalog[item.source].label} · {notificationTimeText(item)}
                    </Text>
                  </View>
                </Pressable>
              </View>
            )}
            {conversation && actorUser && onOpenActor && !actorInHeader ? (
              <NotificationContactTitle user={actorUser} onPress={() => onOpenActor(actorUser)} />
            ) : null}
            {markMessage ? (
              <View style={styles.readFailure} accessibilityLiveRegion="polite">
                <Text style={[styles.errorText, styles.sourceErrorText]}>{markMessage}</Text>
                {onRetryMark ? (
                  <AppButton compact label="重试已读状态" disabled={markBusy} onPress={onRetryMark} />
                ) : null}
              </View>
            ) : null}
            {conversation && (detail.contentHtml || detail.contentText) ? (
              <View style={styles.conversationOriginal}>
                {detail.contentHtml ? (
                  <DetailHtml contentWidth={contentWidth - 50} html={detail.contentHtml} {...detailHtmlProps} />
                ) : null}
                {detail.contentText ? (
                  <Text selectable style={styles.detailBody}>
                    {detail.contentText}
                  </Text>
                ) : null}
              </View>
            ) : null}
            {conversation && emptyConversation ? (
              <Text style={styles.conversationNotice}>{chatConversation ? '暂无聊天消息' : '暂无私信'}</Text>
            ) : null}
            {conversation && detail.historyNotice ? (
              <Text style={styles.conversationNotice}>{detail.historyNotice}</Text>
            ) : null}
            {conversation && detail.messageHistory ? (
              <View style={styles.conversationHistory} accessibilityLiveRegion="polite">
                {detail.messageHistory.olderCursor && onLoadEarlierMessages ? (
                  <AppButton
                    compact
                    variant="ghost"
                    loading={historyBusy}
                    label={historyBusy ? '加载中' : '加载更早消息'}
                    accessibilityLabel="加载更早消息"
                    disabled={historyBusy || !routeActive}
                    onPress={() => {
                      conversationAutoScroll.userScrolled();
                      onLoadEarlierMessages();
                    }}
                  />
                ) : detail.messageHistory.olderCursor === null && !anchoredHistory && !historyError ? (
                  <Text style={styles.conversationNotice}>已到最早消息</Text>
                ) : null}
                {historyError && !anchoredHistory ? (
                  <>
                    <Text style={styles.errorText}>{historyError}</Text>
                    {onResetMessageHistory ? (
                      <AppButton
                        compact
                        variant="ghost"
                        label="重新读取会话"
                        disabled={historyBusy || !routeActive}
                        onPress={onResetMessageHistory}
                      />
                    ) : null}
                  </>
                ) : null}
              </View>
            ) : null}
          </View>
          {conversation ? (
            <>
              <View key="spacer" collapsable={false} style={styles.conversationSpacer} />
              {messageRows}
              {systemTimeline ? (
                <View style={styles.readOnlyNotice}>
                  <Text style={styles.noticeText}>{readOnlyText}</Text>
                </View>
              ) : null}
              {newerCursor && onLoadLaterMessages ? (
                <AppButton
                  compact
                  variant="ghost"
                  loading={historyBusy}
                  label={historyBusy ? '加载中' : '加载更新消息'}
                  accessibilityLabel="加载更新消息"
                  disabled={historyBusy || !routeActive}
                  onPress={onLoadLaterMessages}
                />
              ) : null}
            </>
          ) : (
            <>
              {detail.contentHtml ? (
                <DetailHtml contentWidth={contentWidth} html={detail.contentHtml} {...detailHtmlProps} />
              ) : null}
              {detail.contentText ? (
                <Text selectable style={styles.detailBody}>
                  {detail.contentText}
                </Text>
              ) : null}
              {!canOpenTopic && !detail.policy ? (
                <View style={styles.readOnlyNotice}>
                  <Text style={styles.noticeText}>{readOnlyText}</Text>
                </View>
              ) : null}
            </>
          )}
          {detail.policy && onSetPolicyAcceptance ? (
            <DiscoursePolicyPanel
              policy={detail.policy}
              busy={policyBusy}
              disabled={policyDisabled || !routeActive}
              error={policyError}
              status={policyStatus}
              onSetAcceptance={onSetPolicyAcceptance}
            />
          ) : null}
        </ScrollView>
        {conversation && showLatestMessage ? (
          <View testID="notification-latest-message-action" pointerEvents="box-none" style={styles.latestMessageAction}>
            <FloatingIconButton
              icon={ChevronDown}
              label={newerCursor ? '跳到当前末尾' : '回到最新消息'}
              onPress={() => {
                conversationAutoScroll.reset();
                setShowLatestMessage(false);
                scrollRef.current?.scrollToEnd({ animated: true });
              }}
            />
          </View>
        ) : null}
      </View>
      {anchoredHistory && historyError ? (
        <View style={styles.detailRecovery} accessibilityLiveRegion="polite">
          <Text style={styles.errorText}>{historyError}</Text>
          {onResetMessageHistory ? (
            <AppButton
              compact
              variant="ghost"
              label="重新读取会话"
              disabled={historyBusy || !routeActive}
              onPress={onResetMessageHistory}
            />
          ) : null}
        </View>
      ) : null}
      {error ? (
        <View style={styles.detailRecovery} accessibilityLiveRegion="polite">
          <Text style={[styles.errorText, styles.sourceErrorText]}>{error}</Text>
          {canRetry ? (
            <AppButton compact label={retryLabel === '重试' ? '重试读取消息' : retryLabel} onPress={onRetry} />
          ) : null}
        </View>
      ) : null}
      {!conversation && canOpenTopic ? (
        <View testID="notification-topic-action-dock" style={[styles.topicActionDock, dockSafeAreaStyle]}>
          <AppButton
            size="lg"
            label={replyToTopic ? '前往主题回复' : '查看相关主题'}
            variant={detail.policy ? 'default' : 'solid'}
            style={styles.topicActionButton}
            onPress={() => onOpenTopic()}
          />
        </View>
      ) : null}
      {detail.reply ? (
        <View testID="notification-reply-dock" style={[styles.replyDock, dockSafeAreaStyle]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              chatConversation
                ? hasDraft
                  ? '继续编辑聊天草稿'
                  : '回复聊天'
                : hasDraft
                  ? '继续编辑私信草稿'
                  : emptyConversation
                    ? '发私信'
                    : '回复私信'
            }
            accessibilityState={{ disabled: replyBusy || Boolean(detail.reply.disabledReason) }}
            disabled={replyBusy || Boolean(detail.reply.disabledReason)}
            style={[styles.replyLauncher, (replyBusy || Boolean(detail.reply?.disabledReason)) && styles.disabled]}
            onPress={() => replyDismissal.open(true, onOpenReply)}
          >
            <View style={styles.replyLauncherBody}>
              {hasDraft ? <Text style={styles.replyLauncherBadge}>草稿</Text> : null}
              <Text
                numberOfLines={1}
                style={[styles.replyLauncherTitle, hasDraft && !replyBusy && styles.replyLauncherDraftText]}
              >
                {replyUploading
                  ? '上传中'
                  : replyBusy
                    ? '发送中'
                    : hasDraft
                      ? replyContent.replace(/\s+/g, ' ').trim()
                      : emptyConversation && !chatConversation
                        ? `发私信给 ${item.actor.name}`
                        : `回复 ${item.actor.name}`}
              </Text>
              <SquarePen
                size={16}
                color={hasDraft && !replyBusy ? theme.primary : theme.muted}
                strokeWidth={1.8}
                accessible={false}
              />
            </View>
          </Pressable>
          {!replyVisible && (replyError || replyStatus) ? (
            <Text style={replyError ? styles.errorText : styles.noticeText} accessibilityLiveRegion="polite">
              {replyError || replyStatus}
            </Text>
          ) : null}
          {detail.reply.disabledReason ? (
            <Text style={styles.replyDisabledReason}>{detail.reply.disabledReason}</Text>
          ) : null}
        </View>
      ) : null}
      {composerSheet}
      <ImagePreviewModal
        preview={routeActive && imagePreview?.scope === previewScope ? imagePreview.gallery : null}
        onClose={() => setImagePreview(null)}
        onSelect={(index) =>
          setImagePreview((current) => (current ? { ...current, gallery: { ...current.gallery, index } } : null))
        }
      />
    </View>
  );
}
