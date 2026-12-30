import { useTopicReplyOrder } from '../useTopicReplyOrder';
import { useTopicVisibleAuthors } from '../useTopicVisibleAuthors';
import { useTopicViewportPosition } from '../useTopicViewportPosition';
import { replyEdgeKey, useTopicReplyEdgeLoad } from '../useTopicReplyEdgeLoad';
import { recordUserInteraction } from '@/platform/activity/userPresence';
import { topicLocationForReply } from '@/domain/forum/topicLocation';
import { useTopicListRows } from '../useTopicListRows';
import { ContentLoadingPlaceholder, SkeletonBlock } from '@/ui/controls/ContentLoadingPlaceholder';
import { TopicOpeningTitle, useOpeningTitle } from './TopicOpeningTitle';
import { createTopicStyles, type TopicStyles } from '../styles';
import {
  createContext,
  memo,
  type ComponentProps,
  type ComponentRef,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import {
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type NativeTouchEvent,
  type StyleProp,
  type ViewStyle,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  ToastAndroid,
  useWindowDimensions,
  View,
  type ViewInstance
} from 'react-native';
import { Searchbar } from 'react-native-paper';
import { FlashList, type FlashListRef, type ListRenderItem } from '@shopify/flash-list';
import * as Clipboard from 'expo-clipboard';
import { type CustomBlockRenderer } from 'react-native-render-html';
import { Bookmark, BookmarkCheck, ChevronDown, Search, ThumbsUp, X } from 'lucide-react-native';
import { useTopicReadingViewport } from '../useTopicReadingViewport';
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
import type { ReplyFilter } from '../model/types';
import { formatDateTime, forumAccessRequirementText } from '@/domain/forum/presentation';
import { contentBoundaryForContinuation } from '../rendering/htmlStyles';

import { FORUM_NODESEEK_STARDUST_TAG as NODESEEK_STARDUST_PLACEHOLDER_TAG } from '@/domain/forum/contentTags';
import { nodeSeekStardustReceiveFromAttributes } from '@/domain/forum/structuredComposer';
import {
  topicStatusBadgeColorStyle,
  topicStatusBadgeTextColorStyle,
  topicTagColorStyles,
  type ReaderTheme
} from '@/ui/theme/tokens';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { EmptyText, RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { PopupMenu, PopupMenuItem } from '@/ui/controls/PopupMenu';
import { PillRail } from '@/ui/controls/SelectionControls';
import { TOUCH_HIT_SLOP } from '@/ui/controls/touchTarget';
import { Avatar } from '@/ui/avatar/Avatar';
import { TOPIC_DETAIL_LIST_PERFORMANCE_PROPS } from '@/ui/list/performance';
import { reportScrollPositionSync } from '@/ui/list/reportScrollPositionSync';
import { topicWithAuthorFallback, userFromTopic } from '@/domain/forum/userNavigation';
import type { InteractionType } from '@/domain/forum/topicActionState';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { linuxDoReactionStats, type DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import {
  addBoostAction,
  LinuxDoBoostButton,
  LinuxDoBoosts,
  LinuxDoReactionButton,
  useLinuxDoInteractionOverlayOpen
} from './LinuxDoPostInteractions';
import { referencedPostAuthorName, replyForQuotedPost, topicForQuotedPost } from '@/domain/forum/quotedPosts';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import {
  TopicPolls,
  pollSelectionBaseline,
  selectedPollOptions,
  type TogglePollSelection,
  type TopicPollSelections
} from './TopicPolls';
import { AcceptedAnswerPreview } from './AcceptedAnswerPreview';
import { DetailActionButton } from './TopicActionBar';
import { canShowNodeSeekReactions, NodeSeekReactionButtons } from './NodeSeekPostInteractions';
import { TopicBodyQuoteCard } from './TopicBodyQuoteCard';
import { MemoizedTopicContentBlock } from './TopicContentBlock';
import { DiscourseReactionPill, MemoizedReplyItem, NodeSeekStatPill, nodeSeekTopicReactionStats } from './ReplyItem';
import { TopicCopySurface } from './TopicCopySurface';
import { topicStatusBadges } from '../model/topicHeaderModel';
import type { TopicActionsController } from '../actions/useTopicActionsController';
import type { useHtmlRenderingController } from '../rendering/useHtmlRenderingController';
import { type TopicSessionController } from '../useTopicSessionController';
import type { TopicScreenRead } from '../useTopicController';
import { buildTopicOpeningContent, type TopicContentItem } from '../model/topicOpeningPresentation';
import {
  getReplyKey,
  replyBodyCopyText,
  topicListItemSpacing,
  type ReplyRow,
  type TopicReplyListItem
} from '../model/replyListModel';
import {
  topicListCompiledRow,
  terminalImagePanelFrame,
  topicListContentScope,
  topicListItemKey,
  type TopicViewportFloor,
  topicListItemType,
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
import { diagnosticRef, type DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { TopicSplitDisclosureProvider, TopicSplitDisclosureScope } from '../rendering/TopicSplitDisclosure';
import { TopicBodyEngine, TopicBodyConfig, useTopicBodyRenderers } from '../rendering/TopicBodyRenderer';
import type { CompiledForumContentRow, ForumContentPart } from '@/domain/forum/topicContentSplit';
import { TopicTableScrollProvider } from '../rendering/topicTableRenderers';
import { NodeSeekStardustCard } from './NodeSeekStardustCard';
import { DiscoursePolicyPanel } from '@/ui/content/DiscoursePolicyPanel';
import {
  TopicSelectionRowProvider,
  TopicSelectionSurface,
  useTopicSelectionRowActive,
  useTopicSelectionRowRef
} from '../selection/TopicSelectionSurface';

const TOPIC_VISIBLE_CONTENT_POSITION = {
  shouldAnchorItem: (item: TopicListItem) =>
    item.type !== 'topicHeader' && item.type !== 'replyControls' && item.type !== 'replyWindowStart'
};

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

function terminalReportId(row: CompiledForumContentRow) {
  return row.type === 'terminalReportHeader'
    ? row.semanticId
    : row.ancestorFrames.find((frame) => frame.kind === 'terminalTab')?.reportSemanticId;
}

function continuesSameLogicalContentGroup(leading: CompiledForumContentRow, trailing: CompiledForumContentRow) {
  const reportId = terminalReportId(leading);
  if (reportId && reportId === terminalReportId(trailing)) return true;

  let ancestorParts: Map<string, ForumContentPart> | undefined;
  for (const frame of trailing.ancestorFrames) {
    ancestorParts ??= new Map();
    ancestorParts.set(frame.semanticId, frame.part);
  }
  const continues = ({ semanticId, part }: Pick<CompiledForumContentRow, 'semanticId' | 'part'>) => {
    if (!contentBoundaryForContinuation(part).trimTrailing) return false;
    const next = ancestorParts?.get(semanticId) ?? (semanticId === trailing.semanticId ? trailing.part : undefined);
    return next !== undefined && contentBoundaryForContinuation(next).trimLeading;
  };
  return continues(leading) || leading.ancestorFrames.some(continues);
}

function rowPresentationPart(row: CompiledForumContentRow) {
  return row.ancestorFrames[0]?.part || row.part;
}

function isOpeningItem(item: TopicListItem): item is Exclude<TopicListItem, TopicReplyListItem> {
  return item.type.startsWith('topic');
}

function topicSeparatorHeight(leading: TopicListItem, trailing?: TopicListItem) {
  if (!trailing || leading.type === 'topicHeader' || trailing.type === 'topicHeader') return 0;
  if (trailing.type === 'topicQuoteContent' && topicListContentScope(leading) === topicListContentScope(trailing))
    return 0;
  const article =
    leading.type === 'topicContent' &&
    trailing.type === 'topicContent' &&
    leading.content.type !== 'poll' &&
    trailing.content.type !== 'poll';
  const spacing = article
    ? 0
    : isOpeningItem(leading) || isOpeningItem(trailing)
      ? 10
      : topicListItemSpacing(leading, trailing);
  const left = topicListCompiledRow(leading);
  const right = topicListCompiledRow(trailing);
  if (!left || !right) return spacing;
  // Continuation can only remove space. Two independent tables are the sole exception.
  const tables = left.type === 'table' && right.type === 'table';
  if (!spacing && !tables) return 0;
  if (topicListContentScope(leading) !== topicListContentScope(trailing)) return spacing;
  return continuesSameLogicalContentGroup(left, right) ? 0 : tables ? 12 : spacing;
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

function YaohuoFavoriteButton({
  actionBusy,
  bookmarked,
  pending,
  verify,
  onPress,
  styles,
  theme
}: {
  actionBusy: boolean;
  bookmarked?: boolean;
  pending: boolean;
  verify?: boolean;
  onPress: () => void;
  styles: TopicStyles;
  theme: ReaderTheme;
}) {
  const stateKnown = bookmarked !== undefined;
  return (
    <DetailActionButton
      active={bookmarked === true}
      tone={stateKnown ? 'favorite' : 'primary'}
      accessibilityLabel={
        verify ? '核对妖火收藏状态' : stateKnown ? (bookmarked ? '取消收藏' : '收藏') : '收藏状态未加载'
      }
      icon={Bookmark}
      activeIcon={BookmarkCheck}
      label={verify ? '核对收藏状态' : stateKnown ? '收藏' : '状态未知'}
      styles={styles}
      theme={theme}
      pending={pending}
      disabled={actionBusy || pending || (!stateKnown && !verify)}
      onPress={onPress}
    />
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
  refreshPosition?: RefObject<ReturnType<typeof useTopicReadingViewport>['captureRefreshPosition'] | null>;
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
    bookmarkOnDiscourseSite: onDiscourseBookmark,
    collectOnNodeSeekSite: onNodeSeekCollection,
    favoriteOnYaohuoSite: onYaohuoFavorite,
    lockNodeSeekPoll: onLockPoll,
    votePoll: onVotePoll,
    policySubmissions,
    setPolicyAcceptance: onSetPolicyAcceptance
  } = actions;
  const {
    selectedTopic,
    commentQuery,
    expandedQuotes,
    debouncedCommentQuery: replyHighlightQuery,
    replyFilter,
    replyOrder
  } = state;
  const {
    topicReplies: sourceReplies,
    loadedQuotedReplies,
    loadingMoreReplies,
    loadingPreviousReplies,
    loadingQuotedFloors,
    replyStartError,
    replyEndError,
    replyRowsPartial,
    repliesError,
    repliesLoading,
    retryReplies,
    unreadReplyCount,
    loadMoreReplies: onLoadMoreReplies,
    loadPreviousReplies: onLoadPreviousReplies,
    requestReplyLocation,
    cancelReplyLocation: onCancelReplyLocation,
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
  const commentSearchRef = useRef<ComponentRef<typeof Searchbar>>(null);
  const commentSearchContainerRef = useRef<ViewInstance>(null);
  const commentSearchMeasureRequestRef = useRef(0);
  const commentSearchActive = active && commentSearchFocused && state.replyComposerIntent.kind === 'closed';
  const commentSearchScopeRef = useCommittedRef(commentSearchActive);
  const commentSearchTouchRef = useRef<NativeTouchEvent | null>(null);
  const endedEmpty = topic?.source === 'yaohuo' && topic.closed && topic.replyCount === 0 && sourceReplies.length === 0;
  const { settings, styles, theme } = useReaderThemeStyles(createTopicStyles);
  const { fontScale: systemFontScale, height: windowHeight, width: windowWidth } = useWindowDimensions();
  const replyOrderMenuTriggerRef = useRef<ViewInstance>(null);
  const item = useMemo(() => topicWithAuthorFallback(topic, selectedTopic) || selectedTopic, [topic, selectedTopic]);
  // Removing the live rows while the opening refetches clamps the native
  // viewport to the end of the opening, before a refresh can restore it.
  const canShowReplies = Boolean(topic);
  const detailTopicStateKey = topicKey(item);
  const detailTopicDiagnosticRef = diagnosticRef('topic', detailTopicStateKey);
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

  const repliesPartialStatus =
    replyRowsPartial && sourceReplies.length > 0 ? `部分评论未能读取，已显示 ${sourceReplies.length} 条` : '';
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
  const recordScrollCommand = useCallback(
    (
      scrollReason: NonNullable<DiagnosticFields['scrollReason']>,
      target: Pick<DiagnosticFields, 'targetIndex' | 'offset'>
    ) => {
      const fields = { source: item.source, topicRef: detailTopicDiagnosticRef, scrollReason, ...target };
      const trace = beginDiagnosticTrace('topic', 'scroll-command', fields);
      finishDiagnosticTrace(trace, 'success', fields);
    },
    [detailTopicDiagnosticRef, item.source]
  );
  const loadedReplyCount = sourceReplies.length;
  const firstReplyFloor = sourceReplies[0]?.floor;
  const lastReplyFloor = sourceReplies.at(-1)?.floor;
  const replyWindowCursor = `${replyEdgeKey(read.replyPreviousCursor)}:${replyEdgeKey(read.replyNextCursor)}`;
  useEffect(() => {
    const fields = {
      source: item.source,
      topicRef: detailTopicDiagnosticRef,
      cursorRef: diagnosticRef('cursor', `${detailTopicStateKey}:${replyOrder}:${replyWindowCursor}`),
      replyOrder,
      itemCount: loadedReplyCount,
      firstFloor: firstReplyFloor,
      lastFloor: lastReplyFloor
    };
    const trace = beginDiagnosticTrace('topic', 'scroll-window', fields);
    finishDiagnosticTrace(trace, 'success', fields);
  }, [
    detailTopicDiagnosticRef,
    detailTopicStateKey,
    firstReplyFloor,
    item.source,
    lastReplyFloor,
    loadedReplyCount,
    replyOrder,
    replyWindowCursor
  ]);
  const newReplyFloorStart = read.newReplyFloorStart ?? Number.POSITIVE_INFINITY;
  const topicSessionKey = JSON.stringify([detailTopicStateKey, mediaSessionIdentity]);
  const [localPolls, setLocalPolls] = useState<{ owner: string; selections: TopicPollSelections }>({
    owner: topicSessionKey,
    selections: {}
  });
  if (localPolls.owner !== topicSessionKey) setLocalPolls({ owner: topicSessionKey, selections: {} });
  const pollSelections = localPolls.selections;
  const togglePollSelection = useCallback<TogglePollSelection>(
    (key, poll, optionId) => {
      setLocalPolls((current) => {
        if (current.owner !== topicSessionKey) return current;
        if (optionId === null) {
          if (!current.selections[key]) return current;
          const selections = { ...current.selections };
          delete selections[key];
          return { owner: topicSessionKey, selections };
        }
        const selected = selectedPollOptions(poll, current.selections[key]);
        const next = poll.multiple
          ? selected.includes(optionId)
            ? selected.filter((id) => id !== optionId)
            : [...selected, optionId]
          : [optionId];
        return {
          owner: topicSessionKey,
          selections: { ...current.selections, [key]: { baseline: pollSelectionBaseline(poll), choices: next } }
        };
      });
    },
    [topicSessionKey]
  );

  const topicColumnStyle = useMemo(() => ({ width: contentWidth }), [contentWidth]);
  const { accessRequirement, contentHtml = '', id = '', polls, preparedContent } = topic || {};
  const opening = useMemo(
    () =>
      buildTopicOpeningContent(
        itemSource ? { accessRequirement, contentHtml, id, polls, preparedContent, source: itemSource } : null
      ),
    [accessRequirement, contentHtml, id, itemSource, polls, preparedContent]
  );
  const { contentItems: topicContentItems, standalonePolls, showsAccessNotice: topicShowsAccessNotice } = opening;
  const titleOnlyV2ex = topic?.source === 'v2ex' && !topicContentItems.length && !standalonePolls;
  const topicPostActions = useMemo(() => {
    if (!topic || topicShowsAccessNotice) return null;
    if (topic.source === 'v2ex') {
      return !titleOnlyV2ex && typeof topic.upvoteCount === 'number' ? (
        <View style={styles.topicStatRail}>
          <NodeSeekStatPill label="UP 票" value={topic.upvoteCount} styles={styles} />
        </View>
      ) : null;
    }
    if (topic.source === 'yaohuo') {
      const bookmarkDecision = decisionFor({ action: 'bookmark' });
      if (!bookmarkDecision.allowed && bookmarkDecision.reason !== 'pending') return null;
      return (
        <View style={styles.topicPrimaryActions}>
          <YaohuoFavoriteButton
            actionBusy={actionBusy}
            pending={bookmarkDecision.reason === 'pending'}
            bookmarked={yaohuoBookmarked ?? topic.bookmarked}
            verify={bookmarkDecision.reason === 'verify'}
            onPress={onYaohuoFavorite}
            styles={styles}
            theme={theme}
          />
        </View>
      );
    }
    const interactionDecision = (interaction: InteractionType) =>
      decisionFor({ action: 'like', interaction, target: topic });
    const bookmarkDecision = decisionFor({ action: 'bookmark' });
    const canBookmark = bookmarkDecision.allowed || bookmarkDecision.reason === 'pending';
    const renderBookmark = () => {
      const { allowed, reason } = bookmarkDecision;
      const nodeSeek = topic.source === 'nodeseek';
      const bookmarked = Boolean(nodeSeek ? topic.collected : topic.bookmarked);
      return (
        <DetailActionButton
          active={bookmarked}
          tone="favorite"
          accessibilityLabel={reason === 'verify' ? '核对收藏状态' : bookmarked ? '取消收藏' : '收藏'}
          count={nodeSeek ? topic.collectionCount : undefined}
          icon={Bookmark}
          activeIcon={BookmarkCheck}
          label={reason === 'verify' ? '收藏待核对' : '收藏'}
          pending={reason === 'pending'}
          styles={styles}
          theme={theme}
          disabled={actionBusy || !allowed}
          onPress={nodeSeek ? onNodeSeekCollection : onDiscourseBookmark}
        />
      );
    };
    if (topic.source === 'nodeseek') {
      const upvoteDecision = interactionDecision('upvote');
      const likeDecision = interactionDecision('like');
      const dislikeDecision = interactionDecision('dislike');
      const canReact = canShowNodeSeekReactions(upvoteDecision, likeDecision, dislikeDecision);
      const stats = canReact ? [] : nodeSeekTopicReactionStats(topic, !canBookmark);
      if (!canReact && !canBookmark && !stats.length) return null;
      return (
        <>
          {stats.length ? (
            <View style={styles.topicStatRail}>
              {stats.map((stat) => (
                <NodeSeekStatPill key={stat.label} label={stat.label} value={stat.value} styles={styles} />
              ))}
            </View>
          ) : null}
          {canReact || canBookmark ? (
            <View style={styles.topicPrimaryActions}>
              {canReact ? (
                <NodeSeekReactionButtons
                  post={topic}
                  upvote={upvoteDecision}
                  like={likeDecision}
                  dislike={dislikeDecision}
                  actionBusy={actionBusy}
                  onInteract={onInteract}
                  styles={styles}
                  theme={theme}
                />
              ) : null}
              {canBookmark ? renderBookmark() : null}
            </View>
          ) : null}
        </>
      );
    }
    if (!isDiscourseSource(topic.source)) return null;
    const likeDecision = interactionDecision('like');
    const canLike = likeDecision.allowed || likeDecision.reason === 'pending';
    const boost = addBoostAction(topic, decisionFor);
    const stats = linuxDoReactionStats(topic, discourseEmojiUrls);
    const showActions = canLike || canBookmark || boost;
    if (!showActions && !stats.length && !topic.siteExtension?.boosts?.length) return null;
    return (
      <>
        {stats.length ? (
          <View style={styles.topicStatRail}>
            {stats.map((stat) => (
              <DiscourseReactionPill compact contentSource={topic.source} key={stat.id} stat={stat} styles={styles} />
            ))}
          </View>
        ) : null}
        {showActions ? (
          <View style={styles.topicPrimaryActions}>
            {canLike ? (
              <LinuxDoReactionButton
                post={topic}
                tone="success"
                accessibilityLabel={topic.liked ? '取消赞' : '点赞'}
                icon={ThumbsUp}
                label="赞"
                pending={likeDecision.reason === 'pending'}
                styles={styles}
                theme={theme}
                disabled={actionBusy || !likeDecision.allowed}
              />
            ) : null}
            <LinuxDoBoostButton action={boost} styles={styles} theme={theme} disabled={actionBusy} />
            {canBookmark ? renderBookmark() : null}
          </View>
        ) : null}
        {topic.source === 'linuxdo' ? <LinuxDoBoosts post={topic} /> : null}
      </>
    );
  }, [
    actionBusy,
    decisionFor,
    discourseEmojiUrls,
    onDiscourseBookmark,
    onInteract,
    onNodeSeekCollection,
    onYaohuoFavorite,
    styles,
    theme,
    titleOnlyV2ex,
    topic,
    topicShowsAccessNotice,
    yaohuoBookmarked
  ]);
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
  const openingPage = read.openingPage;
  const topicPostlude = useMemo(() => {
    const policy = topic?.source === 'linuxdo' ? topic.policy : undefined;
    const cursor = !topicShowsAccessNotice && topic?.yaohuoContinuation;
    if (
      !(cursor && openingPage) &&
      !topic?.editHistory?.length &&
      !standalonePolls &&
      !topicPostActions &&
      !(policy && !topicShowsAccessNotice)
    )
      return null;
    const policySubmission = policy ? policySubmissions[policy.postId] : undefined;
    return (
      <>
        {cursor && openingPage
          ? renderTopicListItemFrame(
              <View style={[styles.topicFooter, topicColumnStyle]}>
                <AppButton
                  variant="ghost"
                  label={openingPage.error ? '重试加载正文' : `加载更多(${cursor.page}/${cursor.total})`}
                  loading={openingPage.loading}
                  onPress={() => void openingPage.load()}
                />
              </View>,
              'topic-opening-page'
            )
          : null}
        {topic?.editHistory?.length
          ? renderTopicListItemFrame(
              <View style={[styles.editHistory, topicColumnStyle]}>
                <Text accessibilityRole="header" style={styles.pollMetaSummary}>
                  修改记录
                </Text>
                <View style={styles.editHistoryEntries}>
                  {topic.editHistory.map((entry, index) => (
                    <Text key={index} style={styles.editHistoryEntry}>
                      <Text style={styles.editHistoryAuthor}>{entry.author}</Text> · {entry.time}
                    </Text>
                  ))}
                </View>
              </View>,
              'topic-edit-history'
            )
          : null}
        {policy
          ? renderTopicListItemFrame(
              <View style={[styles.replyListItem, topicColumnStyle]}>
                <DiscoursePolicyPanel
                  policy={policy}
                  busy={actionBusy}
                  disabled={!decisionFor({ action: 'policy' }).allowed || Boolean(policySubmission)}
                  status={policySubmission ? '请刷新公告核对阅读状态' : undefined}
                  onSetAcceptance={(accepted) => void onSetPolicyAcceptance(policy, accepted)}
                />
              </View>,
              'topic-policy'
            )
          : null}
        {standalonePolls
          ? renderTopicListItemFrame(
              <View style={[styles.replyListItem, topicColumnStyle]}>
                <View style={styles.articleBody}>{renderPolls(standalonePolls, 'topic', topic?.source)}</View>
              </View>,
              'topic-polls'
            )
          : null}
        {topicPostActions
          ? renderTopicListItemFrame(
              <View style={[styles.topicPostActionArea, topicColumnStyle]}>{topicPostActions}</View>,
              'topic-actions'
            )
          : null}
      </>
    );
  }, [
    actionBusy,
    decisionFor,
    standalonePolls,
    openingPage,
    onSetPolicyAcceptance,
    policySubmissions,
    renderPolls,
    renderTopicListItemFrame,
    styles,
    topic,
    topicColumnStyle,
    topicPostActions,
    topicShowsAccessNotice
  ]);
  const positionCommand = read.readingEntry?.command;
  const {
    topicListItems,
    visibleOpeningItems,
    showOpening,
    topicSelectionItems,
    networkMediaCount,
    plannedRowCount,
    replyWindowStartIndex,
    replyQuotes,
    markReplyQuoteContentLayout,
    firstArticleBodyKey,
    replyDisplayCount,
    replyBoundaryConfirmed,
    terminalReplyItemKey,
    hasReplies,
    quoteSessionIdentity,
    imagePreviewDescriptors,
    disclosureStore,
    accepted
  } = useTopicListRows({
    topic,
    opening,
    read,
    state,
    active,
    mediaSessionIdentity,
    nodeSeekUserId,
    canShowReplies,
    topicPostludeVisible: !!topicPostlude,
    fontScale: settings.fontScale,
    highlightColor: theme.primarySoft
  });
  const { repliesByFloor } = replyQuotes;
  const {
    answer: acceptedAnswer,
    reply: acceptedAnswerReply,
    expanded: acceptedAnswerExpanded,
    viewKey: acceptedAnswerViewKey,
    loading: acceptedAnswerLoading,
    loadedTarget: loadedAcceptedReplyTarget,
    expand: changeAcceptedAnswerExpanded,
    revealFull: revealAcceptedAnswerFull,
    load: loadAcceptedAnswer
  } = accepted;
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
  const copyAcceptedAnswerToClipboard = useCallback(() => {
    const copyText = acceptedAnswerReply && replyBodyCopyText(acceptedAnswerReply);
    if (!copyText) return;
    void Clipboard.setStringAsync(copyText)
      .then(() => ToastAndroid.show('评论已复制', ToastAndroid.SHORT))
      .catch(() => ToastAndroid.show('复制失败', ToastAndroid.SHORT));
  }, [acceptedAnswerReply]);
  const layout = `${contentWidth}:${systemFontScale}:${settings.fontFamily}:${settings.fontScale}:${settings.lineHeight}`;
  const readingLayout = 'r2-' + stableTextHash(layout) + '-';
  const topicSelectionSessionKey = detailTopicStateKey + ':' + layout;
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
  const [loadedDetailKey, setLoadedDetailKey] = useState('');
  useLayoutEffect(() => {
    if (!topic) setLoadedDetailKey('');
  }, [topic]);
  const onListLoad = useCallback(() => setLoadedDetailKey(detailTopicStateKey), [detailTopicStateKey]);
  const {
    visible: replyOrderMenuOpen,
    placement: replyOrderMenuPlacement,
    open: openReplyOrderMenu,
    close: closeReplyOrderMenu,
    select: selectReplyOrder
  } = useTopicReplyOrder({
    active,
    windowHeight,
    windowWidth,
    trigger: replyOrderMenuTriggerRef,
    order: replyOrder,
    changeOrder: onReplyOrderChange
  });
  const replyOrderLabel = replyOrder === 'newest' ? '倒序' : '正序';
  const {
    viewport: nativeViewportRef,
    recordLayout,
    recordPosition,
    recordScroll
  } = useTopicListViewport(detailTopicStateKey, item.source, detailTopicDiagnosticRef);
  const revealCommentSearch = useCallback(() => {
    const request = ++commentSearchMeasureRequestRef.current;
    if (!commentSearchScopeRef.current || !Keyboard.isVisible()) return;
    const container = commentSearchContainerRef.current;
    const scroller = topicScrollRef.current?.getNativeScrollRef()?.getNativeScrollRef();
    if (!container || !scroller) return;
    container.measureInWindow((_x, y, _width, height) => {
      const keyboard = Keyboard.metrics();
      if (!keyboard || y + height + 12 <= keyboard.screenY) return;
      // Android can scroll for focus before FlashList accepts that offset.
      container.measureLayout(scroller, (_left, contentY, _contentWidth, contentHeight) => {
        scroller.measureInWindow((_scrollX, viewportY, _viewportWidth, viewportHeight) => {
          const currentKeyboard = Keyboard.metrics();
          if (
            !currentKeyboard ||
            !commentSearchScopeRef.current ||
            request !== commentSearchMeasureRequestRef.current ||
            container !== commentSearchContainerRef.current ||
            scroller !== topicScrollRef.current?.getNativeScrollRef()?.getNativeScrollRef()
          )
            return;
          const visibleHeight = Math.min(viewportHeight, currentKeyboard.screenY - viewportY);
          if (visibleHeight <= 0) return;
          topicScrollRef.current?.scrollToOffset({
            animated: false,
            offset: Math.max(0, contentY + contentHeight + 12 - visibleHeight)
          });
        });
      });
    });
  }, [commentSearchScopeRef, topicScrollRef]);
  useLayoutEffect(() => {
    if (commentSearchActive) revealCommentSearch();
  }, [commentSearchActive, revealCommentSearch]);
  useEffect(() => {
    const subscription = Keyboard.addListener('keyboardDidShow', revealCommentSearch);
    return () => subscription.remove();
  }, [revealCommentSearch]);
  const {
    confirm: confirmTargetPosition,
    cancel: cancelTargetPosition,
    ownsScroll: targetOwnsScroll,
    endScroll: endTargetScroll,
    directStart,
    highlightedKey: highlightedTargetKey
  } = useTopicViewportPosition({
    active,
    topicKey: detailTopicStateKey,
    loadedDetailKey,
    orderReady: !repliesLoading && !repliesError,
    canShowReplies,
    filtersActive: Boolean(commentQuery || replyFilter !== 'all'),
    clearFilters: clearReplyFilters,
    readingEntry: read.readingEntry,
    readingLayout,
    items: topicListItems,
    mediaSessionIdentity: topic ? mediaSessionIdentity : undefined,
    viewport: nativeViewportRef,
    list: topicScrollRef,
    recordScroll: recordScrollCommand
  });
  const canShowTopic = read.readingEntry?.canShowTopic !== false;
  const listDrawn = Boolean(topic) && loadedDetailKey === detailTopicStateKey;
  const listVisible = listDrawn && canShowTopic;
  const showEntryCover = !listVisible && !directStart;
  const entryLoadingLabel = topic && !canShowTopic && read.readingEntry?.location ? '正在定位阅读位置' : '正在加载正文';
  const readingActive = active && listVisible && !topicShowsAccessNotice && !readingPaused && !bodyMediaPaused;
  const {
    visible: readingVisibleRef,
    reportViewport,
    reportDisplayedRows,
    observe,
    captureRefreshPosition,
    interact
  } = useTopicReadingViewport({
    topicId: selectedTopic.id,
    topicKey: detailTopicStateKey,
    sessionKey: topicSessionKey,
    readingLayout,
    items: topicListItems,
    runtime: read.readingRuntime,
    active: !!readingActive,
    onFloor: active && listVisible && canShowReplies && !topicShowsAccessNotice ? onViewportFloorChange : undefined,
    listRef: topicScrollRef,
    viewportRef: nativeViewportRef,
    separatorHeight: topicSeparatorHeight
  });
  useImperativeHandle(refreshPosition, () => captureRefreshPosition, [captureRefreshPosition]);
  const confirmViewport = useCallback(() => {
    confirmTargetPosition();
    reportViewport();
  }, [confirmTargetPosition, reportViewport]);
  const onListViewportLayout = useCallback(
    (event: LayoutChangeEvent) => {
      recordLayout(event.nativeEvent.layout.height);
      confirmViewport();
      revealCommentSearch();
    },
    [confirmViewport, recordLayout, revealCommentSearch]
  );
  const readVisibleAuthors = useTopicVisibleAuthors({
    enabled: active && !topicShowsAccessNotice,
    topic,
    topicKey: detailTopicStateKey,
    sessionIdentity: quoteSessionIdentity,
    viewport: readingVisibleRef,
    expandedAnswer: acceptedAnswerExpanded ? acceptedAnswerReply : undefined,
    repliesByFloor,
    showAuthors: read.showVisibleQuoteAuthors
  });
  const handleViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: Parameters<typeof observe>[0] }) => {
      if (!observe(viewableItems)) return;
      readVisibleAuthors();
      confirmTargetPosition();
    },
    [observe, confirmTargetPosition, readVisibleAuthors]
  );
  const {
    stop: stopReplyScroll,
    begin: beginEdgeScroll,
    advance: advanceReplyScroll,
    synchronize: synchronizeReplyScroll,
    momentumBegin: beginEdgeMomentum,
    momentumEnd: endEdgeMomentum,
    dragEnd: endEdgeDrag,
    phase: replyScrollPhase
  } = useTopicReplyEdgeLoad({
    active,
    read,
    startIndex: replyWindowStartIndex,
    endIndex: topicListItems.length - 1,
    list: topicScrollRef
  });
  const beginReplyScroll = useCallback(
    ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
      cancelTargetPosition();
      onCancelReplyLocation();
      interact();
      beginEdgeScroll(nativeEvent);
    },
    [beginEdgeScroll, cancelTargetPosition, interact, onCancelReplyLocation]
  );
  const scrollToAcceptedAnswer = useCallback(() => {
    if (!loadedAcceptedReplyTarget) return;
    stopReplyScroll();
    requestReplyLocation(loadedAcceptedReplyTarget);
  }, [loadedAcceptedReplyTarget, requestReplyLocation, stopReplyScroll]);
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
  useLayoutEffect(() => {
    stopReplyScroll();
  }, [
    active,
    detailTopicStateKey,
    mediaSessionIdentity,
    replyFilter,
    replyOrder,
    commentQuery,
    stopReplyScroll,
    positionCommand
  ]);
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
      const sameQuote = (neighbor?: TopicListItem) =>
        owner.type === 'topicQuoteContent' &&
        neighbor?.type === 'topicQuoteContent' &&
        neighbor.instanceKey === owner.instanceKey;
      const quoteBodyLast =
        owner.type === 'topicQuoteContent' && index !== undefined
          ? !sameQuote(visibleOpeningItems[index + 1])
          : undefined;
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
      const bodyStyle =
        owner.type === 'topicQuoteContent' && index !== undefined && !sameQuote(visibleOpeningItems[index - 1])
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
          ? [styles.quoteBox, quoteBodyLast ? styles.quoteRowBottom : styles.quoteRowContinuation]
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
          trimTrailingBlockSpacing={quoteBodyLast}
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
      visibleOpeningItems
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
  const replyActions = useMemo(
    () => ({
      actionBusy,
      decisionFor,
      onDeleteReply,
      onEditReply,
      onInteract,
      onLocateReply: (target: ReplyLocationTarget) => void requestReplyLocation(target),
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
      requestReplyLocation,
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
  const renderListItem = useCallback<ListRenderItem<TopicListItem>>(
    ({ index, item: listItem }) => {
      if (listItem.type === 'topicHeader') return listHeader;
      if (listItem.type === 'topicContent' || listItem.type === 'topicQuoteContent')
        return renderOpeningContent(listItem, listItem.content, index);
      if (listItem.type === 'topicQuoteSummary') {
        const { instanceKey, quote } = listItem.content;
        const { reference } = quote;
        const quotedPost = replyForQuotedPost(reference, itemSource, item.id, repliesByFloor, loadedQuotedReplies);
        const expanded = Boolean(expandedQuotes[instanceKey]);
        const authorName = referencedPostAuthorName(quotedPost, quote.author?.label) || '引用内容';
        const sameTopic = reference.source === itemSource && reference.topicId === item.id;
        const quotedTopic = sameTopic ? null : topicForQuotedPost(quote, item.url);
        const canOpenReference = sameTopic || Boolean(quotedTopic);
        const openReference = () => {
          if (sameTopic) {
            requestReplyLocation({ floor: reference.postNumber });
          } else if (quotedTopic) {
            onOpenTopic(quotedTopic, topicLocationForReply(reference.source, { floor: reference.postNumber }));
          }
        };
        return renderTopicListItemFrame(
          <View style={[styles.replyListItem, topicColumnStyle]}>
            <TopicBodyQuoteCard
              completeContentMountedExternally={expanded && Boolean(quotedPost)}
              expanded={expanded}
              header={
                <>
                  <Avatar
                    contentSource={reference.source}
                    small
                    name={authorName}
                    uri={quote.author?.avatar || quotedPost?.authorAvatar}
                  />
                  <Pressable
                    accessibilityLabel={`${authorName}，${
                      sameTopic
                        ? `定位引用回复，第 ${reference.postNumber} 楼`
                        : `打开引用楼层，第 ${reference.postNumber} 楼`
                    }`}
                    accessibilityRole={canOpenReference ? 'button' : undefined}
                    disabled={!canOpenReference}
                    style={[styles.quoteAuthorTextBlock, styles.quoteTopicLink]}
                    onPress={openReference}
                  >
                    <Text style={styles.quoteAuthorText} numberOfLines={1}>
                      {authorName}
                    </Text>
                    <Text style={[styles.replyMeta, styles.quoteMeta]} numberOfLines={1}>
                      引用 #{reference.postNumber}
                      {quotedPost?.postType === 4 ? ' · 工作人员私语' : ''}
                    </Text>
                  </Pressable>
                </>
              }
              loading={Boolean(loadingQuotedFloors[instanceKey])}
              preview={quote.preview ? <Text style={styles.quotePreviewText}>{quote.preview}</Text> : undefined}
              previewTestID={`topic-quote-preview-${reference.topicId}-${reference.postNumber}`}
              styles={styles}
              testID={`topic-quote-${reference.topicId}-${reference.postNumber}`}
              theme={theme}
              title={
                quote.topicTitle ? (
                  <Pressable
                    accessibilityLabel={
                      sameTopic
                        ? `定位引用主题，${quote.topicTitle}，第 ${reference.postNumber} 楼`
                        : `打开引用主题，${quote.topicTitle}`
                    }
                    accessibilityRole={canOpenReference ? 'button' : undefined}
                    disabled={!canOpenReference}
                    style={styles.quoteTopicLink}
                    onPress={openReference}
                  >
                    <Text style={styles.quoteTopicLinkText} numberOfLines={2}>
                      {quote.topicTitle}
                    </Text>
                  </Pressable>
                ) : undefined
              }
              onToggle={() => onToggleTopicBodyQuote({ instanceKey, reference, quotedPost })}
            />
          </View>,
          listItem.key
        );
      }
      if (listItem.type === 'topicAcceptedAnswer') {
        if (!acceptedAnswer || !topic) return null;
        return renderTopicListItemFrame(
          <View style={[styles.replyListItem, topicColumnStyle]}>
            <AcceptedAnswerPreview
              key={acceptedAnswer.instanceKey}
              contentSource={topic.source}
              expanded={acceptedAnswerExpanded}
              floor={acceptedAnswer.floor}
              fullAnswerVisible={!listItem.preview}
              loading={acceptedAnswerLoading}
              quoteAuthorName={(quote) =>
                referencedPostAuthorName(
                  replyForQuotedPost(quote.reference, topic.source, topic.id, repliesByFloor, loadedQuotedReplies),
                  quote.author?.label
                )
              }
              reply={acceptedAnswerReply}
              styles={styles}
              theme={theme}
              onExpandedChange={changeAcceptedAnswerExpanded}
              onLoad={loadAcceptedAnswer}
              onReadMore={loadedAcceptedReplyTarget ? scrollToAcceptedAnswer : revealAcceptedAnswerFull}
            >
              {listItem.content.length ? (
                <TopicCopySurface ownerKey={acceptedAnswerViewKey} onCopy={copyAcceptedAnswerToClipboard}>
                  {listItem.content.map((content) => renderOpeningContent(listItem, content))}
                </TopicCopySurface>
              ) : null}
            </AcceptedAnswerPreview>
          </View>,
          listItem.key
        );
      }
      if (listItem.type === 'topicPostlude') {
        return topicPostlude;
      }
      if (listItem.type === 'replyControls') {
        return renderTopicListItemFrame(
          <View style={[styles.replyHeader, topicColumnStyle]}>
            <View style={styles.sectionHeader}>
              <Text style={titleOnlyV2ex ? styles.panelTitle : styles.sectionTitle}>
                {titleOnlyV2ex ? '回复' : '回复列表'}
                {typeof replyDisplayCount === 'number' ? (
                  <Text style={styles.countText}> {replyDisplayCount} 条</Text>
                ) : null}
              </Text>
            </View>
            {repliesPartialStatus ? (
              <Text style={[styles.noticeText, titleOnlyV2ex && styles.titleOnlyNoticeText]}>
                {repliesPartialStatus}
              </Text>
            ) : null}
            {!endedEmpty ? (
              <>
                <View style={styles.replySelectionRow}>
                  <View style={styles.replyFilterRailSlot}>
                    <PillRail
                      layout="wrap"
                      variant="subtabs"
                      items={[
                        { value: 'all', label: '全部' },
                        { value: 'author', label: '只看楼主' },
                        { value: 'images', label: '只看带图' }
                      ]}
                      value={replyFilter}
                      onChange={(value) => onReplyFilterChange(value as ReplyFilter)}
                    />
                  </View>
                  <Pressable
                    ref={replyOrderMenuTriggerRef}
                    collapsable={false}
                    accessibilityRole="button"
                    accessibilityLabel={`回复排序，当前${replyOrderLabel}`}
                    accessibilityState={{ expanded: replyOrderMenuOpen }}
                    hitSlop={TOUCH_HIT_SLOP}
                    style={styles.replyOrderButton}
                    onPress={openReplyOrderMenu}
                  >
                    <Text style={styles.replyOrderButtonText}>{replyOrderLabel}</Text>
                    <ChevronDown size={14} color={theme.primary} strokeWidth={1.8} />
                  </Pressable>
                  <PopupMenu
                    scrollable
                    accessibilityLabel="关闭回复排序菜单"
                    placementStyle={replyOrderMenuPlacement}
                    visible={active && replyOrderMenuOpen}
                    onRequestClose={closeReplyOrderMenu}
                  >
                    <PopupMenuItem
                      compact
                      label="正序"
                      selected={replyOrder === 'oldest'}
                      onPress={() => selectReplyOrder('oldest')}
                    />
                    <PopupMenuItem
                      compact
                      label="倒序"
                      last
                      selected={replyOrder === 'newest'}
                      onPress={() => selectReplyOrder('newest')}
                    />
                  </PopupMenu>
                </View>
                {read.hasNewReplies ? (
                  <Text style={styles.noticeText}>有新回复</Text>
                ) : unreadReplyCount > 0 ? (
                  <Text style={styles.noticeText}>较上次多 {unreadReplyCount} 条回复</Text>
                ) : null}
                <View
                  ref={commentSearchContainerRef}
                  collapsable={false}
                  onLayout={revealCommentSearch}
                  onTouchStart={({ nativeEvent }) => {
                    commentSearchTouchRef.current = nativeEvent;
                  }}
                >
                  <View pointerEvents="none" style={styles.replySearchBackground} />
                  <Searchbar
                    ref={commentSearchRef}
                    testID="topic-reply-search"
                    accessibilityLabel="评论内查找"
                    searchAccessibilityLabel="查找评论"
                    icon={() => (
                      <View style={styles.replySearchIcon}>
                        <Search size={18} color={theme.muted} strokeWidth={1.8} accessible={false} />
                      </View>
                    )}
                    clearIcon={({ color }) => <X size={18} color={color} strokeWidth={1.8} />}
                    style={styles.replySearchShell}
                    inputStyle={styles.replySearchInput}
                    value={commentQuery}
                    onChange={recordUserInteraction}
                    onChangeText={onCommentQueryChange}
                    onFocus={() => onCommentSearchFocusChange(true)}
                    onBlur={() => onCommentSearchFocusChange(false)}
                    onIconPress={() => commentSearchRef.current?.focus()}
                    placeholder="评论内查找"
                    placeholderTextColor={theme.muted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    submitBehavior="blurAndSubmit"
                    right={() =>
                      commentQuery ? (
                        <IconButton
                          icon={X}
                          iconOnly
                          ghost
                          iconSize={18}
                          label="清空查找"
                          onPress={() => onCommentQueryChange('')}
                        />
                      ) : null
                    }
                  />
                </View>
              </>
            ) : null}
            {hasReplies ? renderReplyErrorState(repliesError) : null}
          </View>
        );
      }

      if (listItem.type === 'replyWindowStart') return renderTopicListItemFrame(renderWindowLoad('start'));

      if (listItem.type === 'emptyReplies') {
        return renderTopicListItemFrame(
          <View style={[styles.replyListItem, topicColumnStyle]}>
            {repliesLoading ? (
              <TopicRepliesPlaceholder
                active={active && listVisible}
                label={replyOrder === 'newest' ? '正在读取最新回复' : '加载回复中'}
                styles={styles}
              />
            ) : repliesError ? (
              renderReplyErrorState(repliesError)
            ) : sourceReplies.length > 0 ? (
              <RecoverableEmptyState
                message="已加载的回复中没有匹配项"
                actionLabel="显示全部回复"
                onAction={clearReplyFilters}
              />
            ) : (
              <EmptyText text="暂无回复" />
            )}
          </View>
        );
      }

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
      acceptedAnswer,
      acceptedAnswerExpanded,
      acceptedAnswerLoading,
      acceptedAnswerReply,
      acceptedAnswerViewKey,
      changeAcceptedAnswerExpanded,
      revealAcceptedAnswerFull,
      active,
      endedEmpty,
      closeReplyOrderMenu,
      commentQuery,
      clearReplyFilters,
      copyAcceptedAnswerToClipboard,
      expandedQuotes,
      listHeader,
      item.id,
      item.url,
      loadedQuotedReplies,
      loadedAcceptedReplyTarget,
      loadingQuotedFloors,
      loadAcceptedAnswer,
      read.hasNewReplies,
      newReplyFloorStart,
      onCommentQueryChange,
      onCommentSearchFocusChange,
      revealCommentSearch,
      onOpenTopic,
      onToggleTopicBodyQuote,
      openReplyOrderMenu,
      onReplyFilterChange,
      policySubmissions,
      pollSelections,
      renderOpeningContent,
      renderTopicListItemFrame,
      renderWindowLoad,
      requestReplyLocation,
      itemSource,
      replyActions,
      replyDisplay,
      replyQuotes,
      replyFilter,
      replyOrderLabel,
      replyOrder,
      replyOrderMenuOpen,
      replyOrderMenuPlacement,
      renderReplyErrorState,
      repliesError,
      hasReplies,
      repliesByFloor,
      replyDisplayCount,
      repliesLoading,
      listVisible,
      repliesPartialStatus,
      scrollToAcceptedAnswer,
      selectReplyOrder,
      sourceReplies.length,
      styles,
      terminalReplyItemKey,
      theme,
      topicColumnStyle,
      topicPostlude,
      titleOnlyV2ex,
      topic,
      unreadReplyCount
    ]
  );

  const directStartOffset = directStart?.offset;
  const initialScrollIndexParams = useMemo(
    () => (directStartOffset ? { viewOffset: directStartOffset } : undefined),
    [directStartOffset]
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
  const handleListContentSizeChange = useCallback(() => {
    confirmTargetPosition();
    revealCommentSearch();
  }, [confirmTargetPosition, revealCommentSearch]);
  const handleListTouchStart = useCallback(({ nativeEvent }: NativeSyntheticEvent<NativeTouchEvent>) => {
    // Exempt the same bubbling touch from the search field and its controls.
    if (commentSearchTouchRef.current !== nativeEvent) commentSearchRef.current?.blur();
    commentSearchTouchRef.current = null;
  }, []);
  const handleListScrollPositionSync = useCallback<
    NonNullable<ComponentProps<typeof FlashList<TopicListItem>>['onScrollPositionSync']>
  >(
    (sample) => {
      synchronizeReplyScroll(sample);
      reportScrollPositionSync('topic', sample);
      recordPosition(sample.offset, sample.viewportLength);
      confirmTargetPosition();
    },
    [confirmTargetPosition, recordPosition, synchronizeReplyScroll]
  );
  const handleListScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const positioning = !listVisible || targetOwnsScroll();
      recordScroll(event.nativeEvent, replyScrollPhase);
      confirmTargetPosition();
      revealCommentSearch();
      onScrollProgress?.(event, positioning);
      interact();
      reportViewport();
      advanceReplyScroll(event.nativeEvent);
    },
    [
      advanceReplyScroll,
      confirmTargetPosition,
      recordScroll,
      listVisible,
      onScrollProgress,
      replyScrollPhase,
      reportViewport,
      interact,
      revealCommentSearch,
      targetOwnsScroll
    ]
  );
  const handleListMomentumScrollEnd = useCallback(() => {
    endTargetScroll();
    endEdgeMomentum();
  }, [endEdgeMomentum, endTargetScroll]);
  const handleListScrollEndDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => endEdgeDrag(event.nativeEvent),
    [endEdgeDrag]
  );
  const showEndLoad = !!(replyEndError || read.replyNextCursor);
  const listFooter = useMemo(() => {
    if (!canShowReplies) return null;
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
    canShowReplies,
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
                      onLoad={onListLoad}
                      initialScrollIndex={directStart && directStart.index >= 0 ? directStart.index : undefined}
                      initialScrollIndexParams={initialScrollIndexParams}
                      onCommitLayoutEffect={confirmViewport}
                      onLayout={onListViewportLayout}
                      onContentSizeChange={handleListContentSizeChange}
                      accessibilityLabel="主题详情，已加载"
                      testID="topic-detail-loaded"
                      style={listStyle}
                      pointerEvents={listVisible ? 'auto' : 'none'}
                      accessibilityElementsHidden={!listVisible}
                      importantForAccessibility={listVisible ? 'auto' : 'no-hide-descendants'}
                      contentContainerStyle={listContentContainerStyle}
                      data={topicListItems}
                      keyExtractor={topicListItemKey}
                      getItemType={topicListItemType}
                      ItemSeparatorComponent={TopicItemSeparator}
                      keyboardShouldPersistTaps="handled"
                      keyboardDismissMode="on-drag"
                      onTouchStart={handleListTouchStart}
                      onScrollPositionSync={handleListScrollPositionSync}
                      onScroll={handleListScroll}
                      scrollEventThrottle={16}
                      onMomentumScrollBegin={beginEdgeMomentum}
                      onMomentumScrollEnd={handleListMomentumScrollEnd}
                      onScrollEndDrag={handleListScrollEndDrag}
                      onScrollBeginDrag={beginReplyScroll}
                      onViewableItemsChanged={handleViewableItemsChanged}
                      {...TOPIC_DETAIL_LIST_PERFORMANCE_PROPS}
                      maintainVisibleContentPosition={TOPIC_VISIBLE_CONTENT_POSITION}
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
