import { useTopicPostlude } from './TopicPostlude';
import { TopicReplySelection } from './TopicReplySelection';
import { useTopicReplySearch } from './TopicReplySearch';
import { useTopicListRows, TOPIC_LIST_ROW_PROPS, topicSeparatorHeight, rowPresentationPart } from '../useTopicListRows';
import { ContentLoadingPlaceholder, SkeletonBlock } from '@/ui/controls/ContentLoadingPlaceholder';
import { TopicOpeningTitle, useOpeningTitle } from './TopicOpeningTitle';
import { createTopicStyles, type TopicStyles } from '../styles';
import {
  createContext,
  memo,
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef
} from 'react';
import {
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewStyle,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View
} from 'react-native';
import type { FlashListRef, ListRenderItem } from '@shopify/flash-list';
import { type CustomBlockRenderer } from 'react-native-render-html';
import { stableTextHash } from '../model/contentIdentity';
import type {
  ReplyLocationTarget,
  TopicLocationTarget,
  SourceErrorInfo,
  Topic,
  TopicDetail,
  TopicPoll,
  UserReference
} from '@/domain/forum/models';
import { topicKey } from '@/domain/forum/entityKeys';
import type { ForumImagePreviewDescriptor } from '@/domain/forum/forumContentMedia';
import type { HtmlRenderers } from '../rendering/types';
import { formatDateTime, forumAccessRequirementText } from '@/domain/forum/presentation';
import { contentBoundaryForContinuation } from '../rendering/htmlStyles';

import { FORUM_NODESEEK_STARDUST_TAG as NODESEEK_STARDUST_PLACEHOLDER_TAG } from '@/domain/forum/contentTags';
import { nodeSeekStardustReceiveFromAttributes } from '@/domain/forum/structuredComposer';
import { topicStatusBadgeColorStyle, topicStatusBadgeTextColorStyle, topicTagColorStyles } from '@/ui/theme/tokens';
import { AppButton } from '@/ui/controls/ButtonControls';
import { EmptyText, RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { Avatar } from '@/ui/avatar/Avatar';
import { TOPIC_DETAIL_LIST_PERFORMANCE_PROPS } from '@/ui/list/performance';
import { topicWithAuthorFallback, userFromTopic } from '@/domain/forum/userNavigation';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { useLinuxDoInteractionOverlayOpen } from './LinuxDoPostInteractions';
import { TopicPolls, useTopicPollSelections } from './TopicPolls';
import { AcceptedAnswerPreview } from './AcceptedAnswerPreview';
import { OpeningQuote } from './TopicBodyQuoteCard';
import { MemoizedTopicContentBlock } from './TopicContentBlock';
import { MemoizedReplyItem } from './ReplyItem';
import { topicStatusBadges } from '../model/topicHeaderModel';
import type { TopicActionsController } from '../actions/useTopicActionsController';
import type { useHtmlRenderingController } from '../rendering/useHtmlRenderingController';
import { type TopicSessionController } from '../useTopicSessionController';
import type { TopicScreenRead } from '../useTopicController';
import { buildTopicOpeningContent, type TopicContentItem } from '../model/topicOpeningPresentation';
import { getReplyKey, type ReplyRow } from '../model/replyListModel';
import {
  terminalImagePanelFrame,
  topicListContentScope,
  type TopicViewportFloor,
  type TopicListItem
} from '../model/topicListModel';

import {
  monotonicNowMs,
  useTopicBodyMediaFirstRowMarker,
  TopicBodyMediaRowBoundary,
  TopicViewportOriginalImageBoundary,
  type TopicBodyMediaAggregate
} from '../media/TopicBodyMediaCoordinator';
import { ManagedTopicContentVideo } from '../media/ManagedTopicContentVideo';
import { TopicListMediaProvider, TopicMediaFlashList } from '../media/TopicMediaFlashList';
import { useTopicListViewport } from '../useTopicListViewport';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { TopicSplitDisclosureProvider, TopicSplitDisclosureScope } from '../rendering/TopicSplitDisclosure';
import { TopicBodyEngine, TopicBodyConfig, useTopicBodyRenderers } from '../rendering/TopicBodyRenderer';
import { TopicTableScrollProvider } from '../rendering/topicTableRenderers';
import { NodeSeekStardustCard } from './NodeSeekStardustCard';
import {
  TopicSelectionRowProvider,
  TopicSelectionSurface,
  useTopicSelectionRowActive,
  useTopicSelectionRowRef
} from '../selection/TopicSelectionSurface';

const CONTENT_ROW_TRIM_LEADING: ViewStyle = {
  borderTopLeftRadius: 0,
  borderTopRightRadius: 0,
  borderTopWidth: 0,
  marginTop: 0,
  paddingTop: 0
};

const CONTENT_ROW_TRIM_TRAILING: ViewStyle = {
  borderBottomLeftRadius: 0,
  borderBottomRightRadius: 0,
  borderBottomWidth: 0,
  marginBottom: 0,
  paddingBottom: 0
};

type OpeningBody = Extract<TopicListItem, { type: 'topicContent' | 'topicQuoteContent' | 'topicAcceptedAnswer' }>;

const TopicStardustActionsContext = createContext<TopicActionsController | null>(null);

const NodeSeekStardustRenderer: CustomBlockRenderer = (props) => {
  const actions = useContext(TopicStardustActionsContext);
  const receive = nodeSeekStardustReceiveFromAttributes(props.tnode.attributes);
  return actions && receive ? <NodeSeekStardustCard actions={actions} receive={receive} /> : null;
};

function TopicSelectionRenderHtmlConfig({
  actions,
  children,
  renderers,
  renderersProps,
  selectable
}: Pick<ComponentProps<typeof TopicBodyConfig>, 'renderers' | 'renderersProps'> & {
  actions?: TopicActionsController;
  children: ReactNode;
  selectable?: boolean;
}) {
  const rowActive = useTopicSelectionRowActive();
  const textSelectable = selectable ?? !rowActive;
  const content = (
    <TopicBodyConfig renderers={renderers} renderersProps={renderersProps} selectable={textSelectable}>
      {children}
    </TopicBodyConfig>
  );
  return actions ? (
    <TopicStardustActionsContext.Provider value={actions}>{content}</TopicStardustActionsContext.Provider>
  ) : (
    content
  );
}

const TopicList = memo(TopicMediaFlashList);
const ReplyLocationContext = createContext<{
  key: string;
  column: ViewStyle;
  start: ViewStyle;
  end: ViewStyle;
} | null>(null);

// Only the column and its internal gaps subscribe. FlashList can keep the same
// renderItem, separator type and reply contents when the highlight expires.
function ReplyLocationFrame(
  props: { row: ReplyRow; style: StyleProp<ViewStyle>; children: ReactNode } | { row: ReplyRow; gap: number }
) {
  const target = useContext(ReplyLocationContext);
  const { row } = props;
  const highlight = target && getReplyKey(row.reply) === target.key ? target : null;
  if ('gap' in props) {
    const size = { height: props.gap };
    return <View style={highlight ? [highlight.column, size] : size} />;
  }
  return (
    <View
      style={
        highlight
          ? [
              highlight.column,
              (row.type === 'reply' || row.type === 'replyStart') && highlight.start,
              (row.type === 'reply' || row.type === 'replyEnd') && highlight.end
            ]
          : props.style
      }
    >
      {props.children}
    </View>
  );
}

function TopicItemSeparator({
  leadingItem,
  trailingItem
}: {
  leadingItem: TopicListItem;
  trailingItem: TopicListItem;
}) {
  const height = topicSeparatorHeight(leadingItem, trailingItem);
  if (!height) return null;
  if ('reply' in leadingItem && 'reply' in trailingItem && leadingItem.reply === trailingItem.reply) {
    return <ReplyLocationFrame row={leadingItem} gap={height} />;
  }
  return <View style={{ height }} />;
}

function TopicEntryProgress({
  label,
  active,
  hasReplies,
  styles
}: {
  label: string;
  active: boolean;
  hasReplies: boolean;
  styles: TopicStyles;
}) {
  return (
    <ContentLoadingPlaceholder label={label} animating={active}>
      <View style={[styles.articleBody, styles.placeholderParagraph]}>
        {(['97%', '89%', '62%'] as const).map((width) => (
          <SkeletonBlock key={width} style={[styles.placeholderLine, { width }]} />
        ))}
      </View>
      {hasReplies ? <ReplySkeletonRows styles={styles} /> : null}
    </ContentLoadingPlaceholder>
  );
}

function TopicRepliesPlaceholder({ label, active, styles }: { label: string; active: boolean; styles: TopicStyles }) {
  return (
    <ContentLoadingPlaceholder label={label} animating={active}>
      <ReplySkeletonRows styles={styles} />
    </ContentLoadingPlaceholder>
  );
}

function ReplySkeletonRows({ styles }: { styles: TopicStyles }) {
  return (['72%', '53%'] as const).map((width) => (
    <View key={width} style={styles.replyCard}>
      <View style={styles.replyHead}>
        <SkeletonBlock style={styles.placeholderReplyAvatar} />
        <View style={[styles.replyAuthorBlock, styles.placeholderAuthor]}>
          <SkeletonBlock style={[styles.placeholderLine, styles.placeholderName]} />
          <SkeletonBlock style={[styles.placeholderMeta, styles.placeholderTime]} />
        </View>
        <SkeletonBlock style={[styles.placeholderMeta, styles.placeholderFloor]} />
      </View>
      <View style={styles.placeholderParagraph}>
        <SkeletonBlock style={[styles.placeholderLine, styles.placeholderFirstLine]} />
        <SkeletonBlock style={[styles.placeholderLine, { width }]} />
      </View>
    </View>
  ));
}

function TopicListItemFrame({
  children,
  firstRowStartedAt,
  selectionRowKey,
  style
}: {
  children: ReactNode;
  firstRowStartedAt?: number;
  selectionRowKey?: string;
  style: ViewStyle;
}) {
  const markFirstRow = useTopicBodyMediaFirstRowMarker();
  const marker = useTopicSelectionRowRef(selectionRowKey);
  const markedRef = useRef<number | undefined>(undefined);
  const handleLayout = useCallback(() => {
    if (firstRowStartedAt === undefined || markedRef.current === firstRowStartedAt) return;
    markedRef.current = firstRowStartedAt;
    markFirstRow(monotonicNowMs() - firstRowStartedAt);
  }, [firstRowStartedAt, markFirstRow]);
  return (
    <TopicSelectionRowProvider active={Boolean(selectionRowKey && marker.active)}>
      {/* Selection changes must keep the quote header and native media mounted. */}
      <View ref={marker.ref} collapsable={false} nativeID={marker.nativeID} style={style} onLayout={handleLayout}>
        {children}
      </View>
    </TopicSelectionRowProvider>
  );
}

export type TopicContentProps = {
  active?: boolean;
  actions: TopicActionsController;
  article: {
    busy: boolean;
    error: SourceErrorInfo | null;
    topic: TopicDetail | null;
    yaohuoBookmarked?: boolean;
  };
  bodyMediaPaused?: boolean;
  html: ReturnType<typeof useHtmlRenderingController> & { contentWidth: number; mediaSessionIdentity: string };
  nodeSeekUserId: number | null;
  onImagePreviewDescriptors: (descriptors: readonly ForumImagePreviewDescriptor[]) => void;
  read: TopicScreenRead;
  session: TopicSessionController;
  topicScrollRef: RefObject<FlashListRef<TopicListItem> | null>;
};

export const TopicContentList = memo(function TopicContentList({
  active = true,
  actions,
  article,
  bodyMediaPaused = false,
  readingPaused: readingPausedByParent = false,
  bottomContentInset = 0,
  commentSearchFocused,
  discourseEmojiUrls,
  headerError,
  html,
  nodeSeekUserId,
  onImagePreviewDescriptors,
  onCommentSearchFocusChange,
  onOpenTopic,
  onOpenUser,
  onScrollProgress,
  onViewportFloorChange,
  refreshPosition,
  read,
  session,
  topicScrollRef
}: TopicContentProps & {
  readingPaused?: boolean;
  bottomContentInset?: number;
  commentSearchFocused: boolean;
  discourseEmojiUrls: DiscourseEmojiUrlMap;
  headerError: ReactNode;
  onCommentSearchFocusChange: (focused: boolean) => void;
  onOpenTopic: (topic: Topic, location?: TopicLocationTarget) => void;
  onOpenUser: (user: UserReference) => void;
  onScrollProgress?: (event: NativeSyntheticEvent<NativeScrollEvent>, positioning: boolean) => void;
  onViewportFloorChange?: (topicKey: string, floor: TopicViewportFloor) => void;
  refreshPosition?: RefObject<ReturnType<typeof useTopicListViewport>['captureRefreshPosition'] | null>;
}) {
  const interactionOverlayOpen = useLinuxDoInteractionOverlayOpen();
  const readingPaused = readingPausedByParent || interactionOverlayOpen;
  const { state, commands } = session;
  const {
    actionBusy,
    decisionFor,
    deleteReply: onDeleteReply,
    editReply: onEditReply,
    interactOnNodeSeek: onInteract,
    lockNodeSeekPoll: onLockPoll,
    votePoll: onVotePoll,
    policySubmissions,
    setPolicyAcceptance: onSetPolicyAcceptance
  } = actions;
  const {
    selectedTopic,
    filters: { commentQuery, replyFilter },
    debouncedCommentQuery: replyHighlightQuery,
    replyOrder
  } = state;
  const {
    topicReplies: sourceReplies,
    loadingMoreReplies,
    loadingPreviousReplies,
    replyStartError,
    replyEndError,
    replyRowsPartial,
    repliesError,
    repliesLoading,
    retryReplies,
    unreadReplyCount,
    loadMoreReplies: onLoadMoreReplies,
    loadPreviousReplies: onLoadPreviousReplies,
    requestLocation,
    toggleReplyQuote: onToggleReplyQuote,
    toggleTopicBodyQuote: onToggleTopicBodyQuote
  } = read;
  const {
    changeCommentQuery: onCommentQueryChange,
    changeReplyFilter: onReplyFilterChange,
    clearReplyFilters,
    changeReplyOrder: onReplyOrderChange
  } = commands.view;
  const onReplyToFloor = commands.composer.replyToFloor;
  const { error: topicError, topic, yaohuoBookmarked } = article;
  const {
    contentWidth,
    htmlBaseStyle,
    htmlRenderers,
    htmlRenderersProps,
    mediaContext,
    mediaSessionIdentity,
    nodeSeekMediaUserAgent
  } = html;
  const {
    field: commentSearch,
    reveal: revealCommentSearch,
    onListTouchStart
  } = useTopicReplySearch({
    active: active && commentSearchFocused && state.replyComposerIntent.kind === 'closed',
    list: topicScrollRef,
    value: commentQuery,
    onChangeText: onCommentQueryChange,
    onFocusChange: onCommentSearchFocusChange
  });
  const endedEmpty = topic?.source === 'yaohuo' && topic.closed && topic.replyCount === 0 && sourceReplies.length === 0;
  const { settings, styles, theme } = useReaderThemeStyles(createTopicStyles);
  const { fontScale: systemFontScale } = useWindowDimensions();
  const item = useMemo(() => topicWithAuthorFallback(topic, selectedTopic) || selectedTopic, [topic, selectedTopic]);
  const detailTopicStateKey = topicKey(item);
  const topicResponseReadyRef = useRef<{ readyAt: number; topicKey: string } | null>(null);
  const topicResponseReadyCandidate = topic
    ? topicResponseReadyRef.current?.topicKey === detailTopicStateKey
      ? topicResponseReadyRef.current.readyAt
      : monotonicNowMs()
    : undefined;
  useLayoutEffect(() => {
    if (!topic || topicResponseReadyCandidate === undefined) {
      topicResponseReadyRef.current = null;
      return;
    }
    if (topicResponseReadyRef.current?.topicKey !== detailTopicStateKey) {
      topicResponseReadyRef.current = {
        readyAt: topicResponseReadyCandidate,
        topicKey: detailTopicStateKey
      };
    }
  }, [detailTopicStateKey, topic, topicResponseReadyCandidate]);

  const renderReplyErrorState = useCallback(
    (error: SourceErrorInfo | null, edge?: 'start' | 'end') =>
      error ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error.message}</Text>
          {error.retryable === false ? null : <AppButton label="重试评论" onPress={() => void retryReplies(edge)} />}
        </View>
      ) : null,
    [retryReplies, styles]
  );
  const itemSource = topic?.source;
  const loadedReplyCount = sourceReplies.length;
  const newReplyFloorStart = read.newReplyFloorStart ?? Number.POSITIVE_INFINITY;
  const topicSessionKey = JSON.stringify([detailTopicStateKey, mediaSessionIdentity]);
  const { pollSelections, togglePollSelection } = useTopicPollSelections(topicSessionKey);

  const topicColumnStyle = useMemo(() => ({ width: contentWidth }), [contentWidth]);
  const { accessRequirement, contentHtml = '', id = '', polls, preparedContent } = topic || {};
  const opening = useMemo(
    () =>
      buildTopicOpeningContent(
        itemSource ? { accessRequirement, contentHtml, id, polls, preparedContent, source: itemSource } : null
      ),
    [accessRequirement, contentHtml, id, itemSource, polls, preparedContent]
  );
  const { contentItems: topicContentItems, standalonePolls } = opening;
  const titleOnlyV2ex = topic?.source === 'v2ex' && !topicContentItems.length && !standalonePolls;
  const firstOpeningRowKey = topicContentItems[0]?.key;
  const renderTopicListItemFrame = useCallback(
    (children: ReactNode, key?: string) => {
      const frame = (
        <TopicListItemFrame
          firstRowStartedAt={key && key === firstOpeningRowKey ? topicResponseReadyCandidate : undefined}
          selectionRowKey={key}
          style={styles.topicListItemFrame}
        >
          {children}
        </TopicListItemFrame>
      );
      return key ? (
        <TopicBodyMediaRowBoundary rowKey={key}>
          <TopicViewportOriginalImageBoundary>{frame}</TopicViewportOriginalImageBoundary>
        </TopicBodyMediaRowBoundary>
      ) : (
        frame
      );
    },
    [firstOpeningRowKey, topicResponseReadyCandidate, styles]
  );
  const renderPolls = useCallback(
    (polls: TopicPoll[], keyPrefix: string, source?: Topic['source'], readOnly = false) => (
      <TopicPolls
        actionBusy={actionBusy}
        decisionFor={readOnly ? undefined : decisionFor}
        embeddedInArticle
        keyPrefix={keyPrefix}
        onLockPoll={onLockPoll}
        onTogglePollSelection={togglePollSelection}
        onVotePoll={onVotePoll}
        pollSelections={pollSelections}
        polls={polls}
        source={source}
        styles={styles}
        theme={theme}
      />
    ),
    [actionBusy, decisionFor, onLockPoll, onVotePoll, pollSelections, styles, theme, togglePollSelection]
  );
  const topicPostlude = useTopicPostlude({
    actions,
    columnStyle: topicColumnStyle,
    discourseEmojiUrls,
    opening,
    openingPage: read.openingPage,
    renderFrame: renderTopicListItemFrame,
    renderPolls,
    titleOnlyV2ex,
    topic,
    yaohuoBookmarked
  });
  const rows = useTopicListRows({
    topic,
    opening,
    read,
    state,
    active,
    mediaSessionIdentity,
    nodeSeekUserId,
    topicPostludeVisible: !!topicPostlude,
    fontScale: settings.fontScale,
    highlightColor: theme.primarySoft
  });
  const {
    topicListItems,
    quoteBoundary,
    showOpening,
    topicSelectionItems,
    networkMediaCount,
    plannedRowCount,
    replyQuotes,
    markReplyQuoteContentLayout,
    firstArticleBodyKey,
    replyDisplayCount,
    replyBoundaryConfirmed,
    terminalReplyItemKey,
    hasReplies,
    imagePreviewDescriptors,
    disclosureStore,
    accepted
  } = rows;
  const layout = `${contentWidth}:${systemFontScale}:${settings.fontFamily}:${settings.fontScale}:${settings.lineHeight}`;
  const readingLayout = 'r2-' + stableTextHash(layout) + '-';
  const topicSelectionSessionKey = detailTopicStateKey + ':' + layout;
  const {
    topicRef: detailTopicDiagnosticRef,
    listVisible,
    showEntryCover,
    highlightedKey: highlightedTargetKey,
    stopReplyScroll,
    reportDisplayedRows,
    captureRefreshPosition,
    interact,
    listProps
  } = useTopicListViewport({
    active,
    topic,
    topicKey: detailTopicStateKey,
    sessionKey: topicSessionKey,
    state,
    read,
    rows,
    list: topicScrollRef,
    readingPaused: readingPaused || bodyMediaPaused,
    readingLayout,
    onFloor: onViewportFloorChange,
    onScrollProgress,
    revealSearch: revealCommentSearch
  });
  useImperativeHandle(refreshPosition, () => captureRefreshPosition, [captureRefreshPosition]);
  useImperativeHandle(commands.position.readerInteraction, () => interact, [interact]);
  const entryLoadingLabel =
    topic && read.readingEntry?.canShowTopic === false && read.readingEntry.location
      ? '正在定位阅读位置'
      : '正在加载正文';
  const catalogReadyElapsedRef = useRef<{ elapsedMs?: number; topicRef: string }>({ topicRef: '' });
  useLayoutEffect(() => {
    onImagePreviewDescriptors(imagePreviewDescriptors);
    if (topicResponseReadyCandidate === undefined) {
      catalogReadyElapsedRef.current = { topicRef: detailTopicDiagnosticRef };
      return;
    }
    const current = catalogReadyElapsedRef.current;
    if (current.topicRef === detailTopicDiagnosticRef && current.elapsedMs !== undefined) return;
    catalogReadyElapsedRef.current = {
      elapsedMs: Math.max(0, Math.floor(monotonicNowMs() - topicResponseReadyCandidate)),
      topicRef: detailTopicDiagnosticRef
    };
  }, [detailTopicDiagnosticRef, imagePreviewDescriptors, onImagePreviewDescriptors, topicResponseReadyCandidate]);
  const bodyMediaDiagnosticSession = useMemo(
    () => ({
      networkMediaCount,
      plannedRowCount,
      responseReadyAt: topicResponseReadyCandidate,
      source: item.source,
      topicRef: detailTopicDiagnosticRef
    }),
    [item.source, detailTopicDiagnosticRef, networkMediaCount, plannedRowCount, topicResponseReadyCandidate]
  );
  const finishBodyMediaDiagnostic = useCallback(
    ({ operation, source, topicRef, phase: _phase, ...counts }: TopicBodyMediaAggregate) => {
      const trace = beginDiagnosticTrace('media', operation, { source, topicRef });
      const catalog = catalogReadyElapsedRef.current;
      finishDiagnosticTrace(
        trace,
        'success',
        catalog.topicRef === topicRef && catalog.elapsedMs !== undefined
          ? { ...counts, catalogReadyElapsedMs: catalog.elapsedMs }
          : counts
      );
    },
    []
  );
  const renderWindowLoad = useCallback(
    (edge: 'start' | 'end') => {
      const start = edge === 'start';
      const error = start ? replyStartError : replyEndError;
      const label = start ? (replyOrder === 'newest' ? '加载更新回复' : '加载更早回复') : '加载更多回复';
      const load = start ? onLoadPreviousReplies : onLoadMoreReplies;
      return (
        <View style={[styles.topicFooter, topicColumnStyle]}>
          {error ? (
            renderReplyErrorState(error, edge)
          ) : (
            <AppButton
              compact
              variant="ghost"
              label={label}
              loading={start ? loadingPreviousReplies : loadingMoreReplies}
              onPress={() => {
                stopReplyScroll();
                void load();
              }}
            />
          )}
        </View>
      );
    },
    [
      loadingMoreReplies,
      loadingPreviousReplies,
      onLoadMoreReplies,
      onLoadPreviousReplies,
      renderReplyErrorState,
      replyEndError,
      replyOrder,
      replyStartError,
      stopReplyScroll,
      styles.topicFooter,
      topicColumnStyle
    ]
  );
  const readingRenderers = useMemo<HtmlRenderers>(
    () => ({ ...htmlRenderers, [NODESEEK_STARDUST_PLACEHOLDER_TAG]: NodeSeekStardustRenderer }),
    [htmlRenderers]
  );
  const genericHtmlRenderers = useTopicBodyRenderers(readingRenderers, theme, htmlBaseStyle.fontSize, 'scroll');
  const renderOpeningContent = useCallback(
    (owner: OpeningBody, contentItem: TopicContentItem, index?: number) => {
      const accepted = owner.type === 'topicAcceptedAnswer';
      const article = owner.type === 'topicContent';
      const frameKey = accepted ? `${owner.key}:${contentItem.key}` : owner.key;
      const quote =
        owner.type === 'topicQuoteContent' && index !== undefined ? quoteBoundary(owner.instanceKey, index) : undefined;
      const row = contentItem.type === 'content' ? contentItem.row : undefined;
      // Swapping the wrapper key or the HTML provider would also discard the mounted photo.
      const panel = terminalImagePanelFrame(row);
      const continuationBoundary = row ? contentBoundaryForContinuation(rowPresentationPart(row)) : null;
      const trimLeadingStyle = continuationBoundary?.trimLeading ? CONTENT_ROW_TRIM_LEADING : undefined;
      const trimTrailingStyle = continuationBoundary?.trimTrailing ? CONTENT_ROW_TRIM_TRAILING : undefined;
      const contentBoundarySpacing =
        continuationBoundary?.trimLeading || continuationBoundary?.trimTrailing
          ? {
              ...(continuationBoundary.trimLeading ? { marginTop: 0 as const } : {}),
              ...(continuationBoundary.trimTrailing ? { marginBottom: 0 as const } : {})
            }
          : undefined;
      const trim = [trimLeadingStyle, trimTrailingStyle];
      const bodyStyle = quote?.first
        ? [styles.quoteBody, styles.quotePanelBody]
        : article && frameKey === firstArticleBodyKey
          ? styles.articleBody
          : undefined;
      const contentContainerStyle = [bodyStyle, trim];
      // A collapsed section can end the visible quote even when its inner content continues.
      const rowStyle = [
        styles.replyListItem,
        topicColumnStyle,
        owner.type === 'topicQuoteContent'
          ? [styles.quoteBox, quote?.last ? styles.quoteRowBottom : styles.quoteRowContinuation]
          : trim
      ];
      const wrapContent = (children: ReactNode) => {
        const content = (
          <View
            key={article && row?.type === 'richText' && !panel ? undefined : frameKey}
            style={contentContainerStyle}
          >
            {children}
          </View>
        );
        if (accepted) return content;
        return renderTopicListItemFrame(<View style={rowStyle}>{content}</View>, frameKey);
      };
      if (contentItem.type === 'accessNotice') {
        return renderTopicListItemFrame(
          <View style={[styles.replyListItem, topicColumnStyle]}>
            <View style={styles.topicAccessNotice}>
              {contentItem.label ? (
                <Text style={[styles.topicAccessBadge, styles.topicAccessNoticeBadge]}>{contentItem.label}</Text>
              ) : null}
              <Text style={styles.topicAccessNoticeTitle}>暂无权限</Text>
              <Text style={styles.topicAccessNoticeDetail}>{contentItem.detail}</Text>
            </View>
          </View>,
          contentItem.key
        );
      }

      if (contentItem.type === 'poll')
        return wrapContent(
          renderPolls(
            [contentItem.poll],
            article ? 'topic' : frameKey,
            accepted ? undefined : article ? topic?.source : owner.source,
            !article
          )
        );
      if (!row) return null;
      if (row.type === 'video') {
        return wrapContent(
          <ManagedTopicContentVideo
            key={`${mediaSessionIdentity}:${row.src}`}
            boundarySpacing={contentBoundarySpacing}
            mediaContext={mediaContext}
            nodeSeekMediaUserAgent={nodeSeekMediaUserAgent}
            poster={row.poster}
            contentType={row.contentType}
            referrerPolicy={row.referrerPolicy}
            src={row.src}
            theme={theme}
          />
        );
      }
      const block = (
        <MemoizedTopicContentBlock
          contentWidth={article ? contentWidth : Math.max(220, contentWidth - 24)}
          query={article ? '' : replyHighlightQuery}
          row={row}
          selectable={accepted ? false : undefined}
          trimTrailingBlockSpacing={quote?.last}
        />
      );
      const needsHtmlConfig =
        !accepted &&
        (panel || (row.type !== 'codeBlock' && row.type !== 'imageGallery' && row.type !== 'terminalReportHeader'));
      return wrapContent(
        <TopicSplitDisclosureScope scopeKey={accepted ? 'accepted-answer' : topicListContentScope(owner)}>
          {needsHtmlConfig ? (
            <TopicSelectionRenderHtmlConfig renderers={genericHtmlRenderers} renderersProps={htmlRenderersProps}>
              {block}
            </TopicSelectionRenderHtmlConfig>
          ) : (
            block
          )}
        </TopicSplitDisclosureScope>
      );
    },
    [
      contentWidth,
      firstArticleBodyKey,
      genericHtmlRenderers,
      htmlRenderersProps,
      mediaContext,
      mediaSessionIdentity,
      nodeSeekMediaUserAgent,
      renderPolls,
      replyHighlightQuery,
      renderTopicListItemFrame,
      styles,
      theme,
      topic?.source,
      topicColumnStyle,
      quoteBoundary
    ]
  );

  const { props: titleProps, selection } = useOpeningTitle(
    item.title,
    item.source === 'linuxdo' ? discourseEmojiUrls : undefined,
    `${detailTopicStateKey}:${mediaSessionIdentity}`,
    showOpening && listVisible,
    topicSelectionItems
  );
  const listHeader = useMemo(() => {
    const topicHeaderStatusBadges = topicStatusBadges(item);
    const author = userFromTopic(item);
    const itemAccessRequirementText = forumAccessRequirementText(item.accessRequirement);
    const hideSummary =
      !topic && (topicError?.reason === 'site-notice' || (item.source === 'yaohuo' && topicError?.loginRequired));
    const tagColors = titleOnlyV2ex || !item.tags?.length ? undefined : topicTagColorStyles(item.tags, theme);
    return (
      <View style={[styles.topicHeaderStack, titleOnlyV2ex && styles.titleOnlyHeaderStack]}>
        <View style={[styles.article, topicColumnStyle]}>
          {!hideSummary ? (
            <View style={styles.topicMetaStack}>
              <TopicOpeningTitle {...titleProps} style={styles.articleTitle} />
              <Pressable
                testID="topic-author"
                accessibilityRole="button"
                disabled={!author}
                style={styles.topicAuthorRow}
                onPress={author ? () => onOpenUser(author) : undefined}
              >
                <Avatar contentSource={item.source} name={item.author} uri={item.authorAvatar} />
                <View style={styles.topicAuthorMeta}>
                  <View style={styles.replyAuthorNameRow}>
                    <Text style={styles.replyAuthor} numberOfLines={1}>
                      {item.author || '未知作者'}
                    </Text>
                    {item.authorLevelLabel ? (
                      <Text
                        style={[styles.replyContextBadge, topicStatusBadgeColorStyle('neutral', theme)]}
                        numberOfLines={1}
                      >
                        {item.authorLevelLabel}
                      </Text>
                    ) : null}
                  </View>
                  <Text style={styles.meta}>
                    {[
                      item.createdAt && formatDateTime(item.createdAt),
                      typeof item.replyCount === 'number' && `${item.replyCount} 回复`,
                      typeof item.viewCount === 'number' && `${item.viewCount} 浏览`,
                      titleOnlyV2ex && topic.upvoteCount && `${topic.upvoteCount} UP 票`
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                </View>
              </Pressable>
              {itemAccessRequirementText ? (
                <Text style={styles.topicAccessBadge}>{itemAccessRequirementText}</Text>
              ) : null}
              {topicHeaderStatusBadges.length ? (
                <View style={styles.topicStatusRow}>
                  {topicHeaderStatusBadges.map((badge) => (
                    <View
                      key={badge.label}
                      style={[styles.topicStatusBadge, topicStatusBadgeColorStyle(badge.tone, theme)]}
                    >
                      <Text
                        style={[styles.topicStatusBadgeText, topicStatusBadgeTextColorStyle(badge.tone, theme)]}
                        numberOfLines={1}
                      >
                        {badge.label}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}
              {item.tags?.length ? (
                <View style={styles.topicTagRow}>
                  {item.tags.map((tag, index) => (
                    <View key={`${tag}-${index}`} style={[styles.topicTagPill, tagColors?.(tag)]}>
                      <Text
                        style={[styles.topicTagText, tagColors && { color: tagColors(tag)?.color }]}
                        numberOfLines={1}
                      >
                        {tag}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}
            </View>
          ) : null}
          {listVisible ? headerError : null}
        </View>
      </View>
    );
  }, [
    titleProps,
    headerError,
    item,
    listVisible,
    onOpenUser,
    styles,
    theme,
    titleOnlyV2ex,
    topic,
    topicColumnStyle,
    topicError
  ]);

  const replyDisplay = useMemo(
    () => ({
      contentWidth,
      copyScope: mediaSessionIdentity,
      discourseEmojiUrls,
      query: replyHighlightQuery,
      source: itemSource,
      styles,
      theme,
      topicAuthor: item.author,
      topicBaseUrl: item.url,
      topicId: item.id,
      topicStateKey: detailTopicStateKey
    }),
    [
      contentWidth,
      mediaSessionIdentity,
      discourseEmojiUrls,
      replyHighlightQuery,
      itemSource,
      styles,
      theme,
      item.author,
      item.url,
      item.id,
      detailTopicStateKey
    ]
  );
  const locateReply = useCallback(
    (target: ReplyLocationTarget) => void requestLocation({ kind: 'reply', target }),
    [requestLocation]
  );
  const replyActions = useMemo(
    () => ({
      actionBusy,
      decisionFor,
      onDeleteReply,
      onEditReply,
      onInteract,
      onLocateReply: locateReply,
      onLockPoll,
      onOpenTopic,
      onOpenUser,
      onQuoteContentLayout: markReplyQuoteContentLayout,
      onReplyToFloor,
      onSetPolicyAcceptance,
      onTogglePollSelection: togglePollSelection,
      onToggleReplyQuote,
      onVotePoll
    }),
    [
      actionBusy,
      decisionFor,
      onDeleteReply,
      onEditReply,
      onInteract,
      locateReply,
      onLockPoll,
      onOpenTopic,
      onOpenUser,
      markReplyQuoteContentLayout,
      onReplyToFloor,
      onSetPolicyAcceptance,
      togglePollSelection,
      onToggleReplyQuote,
      onVotePoll
    ]
  );
  const replyLocation = useMemo(() => {
    if (!highlightedTargetKey) return null;
    return {
      key: highlightedTargetKey,
      // Borrow space from the page gutters so highlighting never reflows a measured reply.
      column: {
        ...styles.replyListItem,
        ...styles.replyLocationHighlight,
        width: contentWidth + 2 * styles.replyLocationHighlight.paddingHorizontal
      },
      start: styles.replyLocationStart,
      end: styles.replyLocationEnd
    };
  }, [contentWidth, highlightedTargetKey, styles]);
  const replyStatus = useMemo(() => {
    const error = renderReplyErrorState(repliesError);
    const partial = replyRowsPartial && loadedReplyCount > 0;
    const updates = read.hasNewReplies ? '有新回复' : unreadReplyCount > 0 ? `较上次多 ${unreadReplyCount} 条回复` : '';
    const replyControls = (
      <View style={[styles.replyHeader, topicColumnStyle]}>
        <View style={styles.sectionHeader}>
          <Text style={titleOnlyV2ex ? styles.panelTitle : styles.sectionTitle}>
            {titleOnlyV2ex ? '回复' : '回复列表'}
            {typeof replyDisplayCount === 'number' ? (
              <Text style={styles.countText}> {replyDisplayCount} 条</Text>
            ) : null}
          </Text>
        </View>
        {partial ? (
          <Text style={[styles.noticeText, titleOnlyV2ex && styles.titleOnlyNoticeText]}>
            {`部分评论未能读取，已显示 ${loadedReplyCount} 条`}
          </Text>
        ) : null}
        {!endedEmpty ? (
          <>
            <TopicReplySelection
              active={active}
              filter={replyFilter}
              order={replyOrder}
              onFilterChange={onReplyFilterChange}
              onOrderChange={onReplyOrderChange}
            />
            {updates ? <Text style={styles.noticeText}>{updates}</Text> : null}
            {commentSearch}
          </>
        ) : null}
        {hasReplies ? error : null}
      </View>
    );
    if (hasReplies) return { replyControls, emptyReplies: null };

    const empty = repliesLoading ? (
      <TopicRepliesPlaceholder
        active={active && listVisible}
        label={replyOrder === 'newest' ? '正在读取最新回复' : '加载回复中'}
        styles={styles}
      />
    ) : error ? (
      error
    ) : loadedReplyCount > 0 ? (
      <RecoverableEmptyState
        message="已加载的回复中没有匹配项"
        actionLabel="显示全部回复"
        onAction={clearReplyFilters}
      />
    ) : (
      <EmptyText text="暂无回复" />
    );
    return { replyControls, emptyReplies: <View style={[styles.replyListItem, topicColumnStyle]}>{empty}</View> };
  }, [
    active,
    clearReplyFilters,
    commentSearch,
    endedEmpty,
    hasReplies,
    listVisible,
    loadedReplyCount,
    onReplyFilterChange,
    onReplyOrderChange,
    read.hasNewReplies,
    renderReplyErrorState,
    repliesError,
    repliesLoading,
    replyDisplayCount,
    replyFilter,
    replyOrder,
    replyRowsPartial,
    styles,
    titleOnlyV2ex,
    topicColumnStyle,
    unreadReplyCount
  ]);

  const renderListItem = useCallback<ListRenderItem<TopicListItem>>(
    ({ index, item: listItem }) => {
      if (listItem.type === 'topicHeader') return listHeader;
      if (listItem.type === 'topicContent' || listItem.type === 'topicQuoteContent')
        return renderOpeningContent(listItem, listItem.content, index);
      if (listItem.type === 'topicQuoteSummary') {
        return renderTopicListItemFrame(
          <View style={[styles.replyListItem, topicColumnStyle]}>
            <OpeningQuote
              instanceKey={listItem.content.instanceKey}
              quote={listItem.content.quote}
              quotes={replyQuotes}
              display={replyDisplay}
              actions={replyActions}
              onToggle={onToggleTopicBodyQuote}
            />
          </View>,
          listItem.key
        );
      }
      if (listItem.type === 'topicAcceptedAnswer') {
        if (!accepted || !topic) return null;
        return renderTopicListItemFrame(
          <View style={[styles.replyListItem, topicColumnStyle]}>
            <AcceptedAnswerPreview
              key={accepted.instanceKey}
              answer={accepted}
              topic={topic}
              quotes={replyQuotes}
              fullAnswerVisible={!listItem.preview}
              onLocateReply={locateReply}
            >
              {listItem.content.length
                ? listItem.content.map((content) => renderOpeningContent(listItem, content))
                : null}
            </AcceptedAnswerPreview>
          </View>,
          listItem.key
        );
      }
      if (listItem.type === 'topicPostlude') return topicPostlude;
      if (listItem.type === 'replyControls' || listItem.type === 'emptyReplies')
        return renderTopicListItemFrame(replyStatus[listItem.type]);
      if (listItem.type === 'replyWindowStart') return renderTopicListItemFrame(renderWindowLoad('start'));

      return renderTopicListItemFrame(
        <ReplyLocationFrame row={listItem} style={[styles.replyListItem, topicColumnStyle]}>
          <MemoizedReplyItem
            row={listItem}
            actions={replyActions}
            display={replyDisplay}
            quotes={replyQuotes}
            pollSelections={pollSelections}
            policySubmission={listItem.reply.policy ? policySubmissions[listItem.reply.policy.postId] : undefined}
            isNew={typeof listItem.reply.floor === 'number' && listItem.reply.floor >= newReplyFloorStart}
            isTerminal={listItem.key === terminalReplyItemKey}
          />
        </ReplyLocationFrame>,
        listItem.key
      );
    },
    [
      accepted,
      listHeader,
      newReplyFloorStart,
      onToggleTopicBodyQuote,
      policySubmissions,
      pollSelections,
      renderOpeningContent,
      renderTopicListItemFrame,
      renderWindowLoad,
      replyActions,
      replyDisplay,
      replyQuotes,
      replyStatus,
      locateReply,
      styles,
      terminalReplyItemKey,
      topic,
      topicColumnStyle,
      topicPostlude
    ]
  );

  const listStyle = useMemo(
    () => [styles.content, styles.topicContent, showEntryCover && { opacity: 0 }],
    [showEntryCover, styles.content, styles.topicContent]
  );
  const listContentContainerStyle = useMemo(
    () => [
      styles.topicContentInner,
      { paddingBottom: Math.max(styles.topicContentInner.paddingBottom, bottomContentInset) }
    ],
    [bottomContentInset, styles.topicContentInner]
  );
  const showEndLoad = !!(replyEndError || read.replyNextCursor);
  const listFooter = useMemo(() => {
    if (!topic) return null;
    if (showEndLoad) return <View style={styles.topicListItemFrame}>{renderWindowLoad('end')}</View>;
    if (!replyBoundaryConfirmed) return null;
    const label = replyOrder === 'newest' ? '已到最早回复' : '已到最新回复';
    return (
      <View style={styles.topicListItemFrame}>
        <Text accessible accessibilityLabel={label} style={[styles.replyEndMarker, topicColumnStyle]}>
          {label}
        </Text>
      </View>
    );
  }, [
    topic,
    renderWindowLoad,
    replyBoundaryConfirmed,
    replyOrder,
    showEndLoad,
    styles.replyEndMarker,
    styles.topicListItemFrame,
    topicColumnStyle
  ]);

  return (
    <TopicBodyEngine settings={settings} styles={html}>
      <TopicSplitDisclosureProvider key={detailTopicStateKey} value={disclosureStore}>
        <TopicTableScrollProvider>
          <TopicListMediaProvider
            items={topicListItems}
            list={topicScrollRef}
            sessionIdentity={`${detailTopicStateKey}:${mediaSessionIdentity}`}
            active={active}
            diagnosticSession={bodyMediaDiagnosticSession}
            onDiagnosticFinish={finishBodyMediaDiagnostic}
            onDisplayedRowsChange={read.readingRuntime ? reportDisplayedRows : undefined}
            paused={bodyMediaPaused}
          >
            <TopicSelectionSurface
              active={Boolean(active)}
              items={selection}
              listRef={topicScrollRef}
              sessionKey={topicSelectionSessionKey}
            >
              <TopicSelectionRenderHtmlConfig
                actions={actions}
                renderers={genericHtmlRenderers}
                renderersProps={htmlRenderersProps}
                selectable={false}
              >
                {topic ? (
                  <ReplyLocationContext.Provider value={replyLocation}>
                    <TopicList
                      contentWidth={contentWidth}
                      ref={topicScrollRef}
                      {...listProps}
                      accessibilityLabel="主题详情，已加载"
                      testID="topic-detail-loaded"
                      style={listStyle}
                      pointerEvents={listVisible ? 'auto' : 'none'}
                      accessibilityElementsHidden={!listVisible}
                      importantForAccessibility={listVisible ? 'auto' : 'no-hide-descendants'}
                      contentContainerStyle={listContentContainerStyle}
                      data={topicListItems}
                      ItemSeparatorComponent={TopicItemSeparator}
                      keyboardShouldPersistTaps="handled"
                      keyboardDismissMode="on-drag"
                      onTouchStart={onListTouchStart}
                      scrollEventThrottle={16}
                      {...TOPIC_DETAIL_LIST_PERFORMANCE_PROPS}
                      {...TOPIC_LIST_ROW_PROPS}
                      ListFooterComponent={listFooter}
                      renderItem={renderListItem}
                    />
                  </ReplyLocationContext.Provider>
                ) : null}
                {showEntryCover ? (
                  <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, styles.topicContent]}>
                    <ScrollView overScrollMode="never" contentContainerStyle={styles.topicContentInner}>
                      {listHeader}
                      <View style={[styles.readingEntryStatus, topicColumnStyle]}>
                        {headerError || (
                          <TopicEntryProgress
                            label={entryLoadingLabel}
                            active={active}
                            hasReplies={Boolean(selectedTopic.replyCount)}
                            styles={styles}
                          />
                        )}
                      </View>
                    </ScrollView>
                  </View>
                ) : null}
              </TopicSelectionRenderHtmlConfig>
            </TopicSelectionSurface>
          </TopicListMediaProvider>
        </TopicTableScrollProvider>
      </TopicSplitDisclosureProvider>
    </TopicBodyEngine>
  );
});
