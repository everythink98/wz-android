import { useStartupPageLayout } from '@/ui/navigation/startupPageLayout';
import { transitionTargets } from '@/ui/navigation/transitionTargets';
import { createFeedStyles } from './styles';
import { recordStartupPhase } from '@/platform/diagnostics/startupTiming';
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject
} from 'react';
import {
  Animated as NativeAnimated,
  I18nManager,
  Pressable,
  Text,
  View,
  useWindowDimensions,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewInstance
} from 'react-native';
import { FlashList, type FlashListRef, type ListRenderItem } from '@shopify/flash-list';
import { BottomTabBarHeightContext } from '@react-navigation/bottom-tabs';
import { RefreshControl, ScrollView } from 'react-native-gesture-handler';
import { TabBar, TabView, type TabBarProps } from 'react-native-tab-view';
import { ChevronDown, SquarePen } from 'lucide-react-native';
import Animated from 'react-native-reanimated';
import { useScrollActionVisibility } from '@/ui/hooks/useScrollActionVisibility';
import type {
  Category,
  FeedFilterState,
  FeedResponse,
  FeedSource,
  Source,
  SourceFeedFilter,
  SourceLoadOutcomeKind,
  Topic
} from '@/domain/forum/models';
import { topicKey } from '@/domain/forum/entityKeys';
import {
  feedCategoriesBySource,
  feedFilterLabel,
  feedFilterMenuGroupsFor,
  feedReadingFilterItems,
  shouldUseFeedFilter,
  shouldUseReadingFilter
} from '@/domain/forum/feedOptions';
import { shouldLoadMoreFeedFromScroll } from './floatingActions';
import { createFeedPageRequests } from './feedPageRequests';
import type { ReadingFilter } from '@/domain/forum/feed';
import type { TopicListItemStateSource } from '@/domain/forum/topicListItemState';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { AppButton, FloatingIconButton } from '@/ui/controls/ButtonControls';
import { EmptyText, LoadingState, NoContentSourcesState, RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { PillRail } from '@/ui/controls/SelectionControls';
import { PopupMenu, PopupMenuItem } from '@/ui/controls/PopupMenu';
import { TopicListCard, TopicListPlaceholder, TopicListSeparator } from '@/ui/topic/TopicCard';
import { NodeSeekFeedCarousel } from './NodeSeekFeedCarousel';
import { FEED_LIST_PERFORMANCE_PROPS } from '@/ui/list/performance';
import { sourceFilterItems, sourceLabel } from '@/domain/forum/presentation';
import { isFeedFilterSource, isTopicCreationSource } from '@/domain/forum/sourceCatalog';
import { NavigationBackdropTarget, NavigationGlass } from '@/ui/navigation/NavigationGlass';
import { LoadingCover } from '@/ui/controls/ContentLoadingPlaceholder';
import { useFeedListPaint } from './useFeedListPaint';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useScopedVisit, useVisitCallback, type ScopedVisit } from '@/ui/hooks/useScopedVisit';

const FeedPager = memo(TabView);
const FeedListPlaceholder = memo(TopicListPlaceholder);
const FeedRouteFocused = createContext(true);

export const FeedScreen = memo(function FeedScreen({
  active: screenActive = true,
  busy,
  accountRecovery,
  categories,
  categoryFilter,
  feedHasMore,
  feedManualContinuation,
  feedItems,
  feedScope,
  newTopics,
  pinIndex,
  carouselTopics,
  feedOutcomeKind,
  feedRefreshFailed,
  feedPage,
  feedFilter,
  feedFilters,
  feedSource,
  isRouteFocused,
  enabledFeedSources,
  failedFeedSources,
  loadMoreFailureSignal,
  loadMoreErrorMessage,
  loadingMore,
  topicStateIndex,
  readingFilter,
  refreshing,
  scrollRef,
  onCategoryChange,
  onCreateTopic,
  onFeedFilterChange,
  onFeedSourceChange,
  onInitialContentReady,
  onManageContentSources,
  onLoadMore,
  onOpenTopic,
  onReadingFilterChange,
  onRefresh,
  onRetrySource,
  onVerifyLinuxDo
}: {
  active?: boolean;
  busy: boolean;
  accountRecovery?: { message: string; actionLabel: string; onAction: () => void };
  categories: Category[];
  categoryFilter: string;
  feedHasMore: boolean;
  feedManualContinuation?: boolean;
  feedItems: Topic[];
  feedScope?: string;
  pinIndex?: FeedResponse['pinIndex'];
  newTopics?: {
    count: number;
    retryLabel?: string;
    loading: boolean;
    disabled?: boolean;
    onPress: () => void;
    highlighted?: ReadonlySet<string>;
  };
  carouselTopics?: Topic[];
  feedOutcomeKind?: SourceLoadOutcomeKind;
  feedRefreshFailed?: boolean;
  feedPage: number;
  feedFilter?: SourceFeedFilter;
  feedFilters: Readonly<FeedFilterState>;
  feedSource: FeedSource;
  isRouteFocused?: () => boolean;
  enabledFeedSources: readonly Source[];
  failedFeedSources?: readonly Source[];
  loadMoreFailureSignal: number;
  loadMoreErrorMessage?: string;
  loadingMore: boolean;
  topicStateIndex: TopicListItemStateSource;
  readingFilter: ReadingFilter;
  refreshing: boolean;
  scrollRef?: RefObject<FlashListRef<Topic> | null>;
  onCategoryChange: (categoryId: string) => void;
  onCreateTopic?: () => void;
  onFeedFilterChange: (filter: SourceFeedFilter) => void;
  onFeedSourceChange: (source: FeedSource) => void;
  onInitialContentReady?: () => void;
  onManageContentSources: () => void;
  onLoadMore: () => void | Promise<unknown>;
  onOpenTopic: (topic: Topic) => void;
  onReadingFilterChange: (filter: ReadingFilter) => void;
  onRefresh: () => void;
  onRetrySource?: (source: Source) => void;
  onVerifyLinuxDo?: () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createFeedStyles);
  const bottomBarHeight = useContext(BottomTabBarHeightContext) ?? 0;
  const [backdropView, setBackdropView] = useState<ViewInstance | null>(null);
  const [sourceHeaderHeight, setSourceHeaderHeight] = useState(
    styles.feedFixedHeader.paddingTop + styles.feedSourceTab.minHeight
  );
  const [secondaryHeaderHeight, setSecondaryHeaderHeight] = useState(48);
  const selection = `${feedSource}:${feedFilter}:${categoryFilter}:${readingFilter}`;
  const listVisit = useScopedVisit(feedScope ?? selection);
  const [headersOnLeave, setHeadersOnLeave] = useState<{ visit: ScopedVisit; news: boolean; retry: boolean }>();
  const internalListRef = useRef<FlashListRef<Topic>>(null);
  const listRef = scrollRef || internalListRef;
  const { width: pagerWidth, height: pagerHeight } = useWindowDimensions();
  const [pageRequests] = useState(createFeedPageRequests);
  const {
    hidden: createActionHidden,
    animatedStyle: createActionAnimation,
    onScroll: updateCreateActionForScroll,
    reset: resetCreateAction
  } = useScrollActionVisibility({
    active: screenActive,
    resetKey: selection
  });
  const enabledFeedSourceItems = useMemo(() => sourceFilterItems(enabledFeedSources), [enabledFeedSources]);
  const categoryGroups = useMemo(() => feedCategoriesBySource(categories), [categories]);
  const allSourcesDisabled = enabledFeedSources.length === 0;
  const creationAvailable = enabledFeedSources.some(
    (source) => isTopicCreationSource(source) && (feedSource === 'all' || feedSource === source)
  );
  const initialContentPhaseRef = useRef<'awaiting-list' | 'awaiting-terminal' | 'reported'>('awaiting-list');
  const initialContentTerminal = !busy && (allSourcesDisabled || Boolean(feedOutcomeKind));
  const feedFailed = feedOutcomeKind === 'error' || feedOutcomeKind === 'auth';
  const firstPageReadFailed = feedRefreshFailed || feedFailed;
  const reportInitialContentReady = useCallback(() => {
    if (initialContentPhaseRef.current === 'reported') return;
    initialContentPhaseRef.current = 'reported';
    recordStartupPhase(
      allSourcesDisabled
        ? 'feed-empty'
        : feedItems.length
          ? 'feed-content'
          : feedOutcomeKind === 'error' || feedOutcomeKind === 'auth'
            ? 'feed-error'
            : 'feed-empty'
    );
    recordStartupPhase('feed-terminal');
    onInitialContentReady?.();
  }, [allSourcesDisabled, feedItems.length, feedOutcomeKind, onInitialContentReady]);
  const handleInitialListLoad = useCallback(() => {
    if (initialContentPhaseRef.current === 'awaiting-list') initialContentPhaseRef.current = 'awaiting-terminal';
    if (!allSourcesDisabled && feedItems.length && !initialContentTerminal) recordStartupPhase('feed-content');
    if (initialContentTerminal) reportInitialContentReady();
  }, [allSourcesDisabled, feedItems.length, initialContentTerminal, reportInitialContentReady]);
  useEffect(() => {
    if (initialContentPhaseRef.current !== 'awaiting-list' && initialContentTerminal) reportInitialContentReady();
  }, [initialContentTerminal, reportInitialContentReady]);
  const visibleFeedItems = useMemo(() => (allSourcesDisabled ? [] : feedItems), [allSourcesDisabled, feedItems]);
  const waitingForTopics = busy && visibleFeedItems.length === 0;
  const { showList, showLoadingCover, onFeedListLoad, onFeedRowsLayout } = useFeedListPaint(
    feedSource,
    waitingForTopics,
    visibleFeedItems.length,
    listRef,
    handleInitialListLoad
  );
  const activeFeedSourceIndex = Math.max(
    0,
    enabledFeedSourceItems.findIndex((item) => item.value === feedSource)
  );
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const feedNavigationState = useMemo(
    () => ({
      index: activeFeedSourceIndex,
      routes: enabledFeedSourceItems.map((item, index) => ({
        key: item.value,
        title: item.label,
        accessibilityLabel: `${item.label}${index === activeFeedSourceIndex ? '，已选择' : ''}`,
        testID: `feed-source-${item.value}`
      }))
    }),
    [activeFeedSourceIndex, enabledFeedSourceItems]
  );
  const feedInitialLayout = useMemo(() => ({ width: pagerWidth }), [pagerWidth]);
  const showFeedFilter = shouldUseFeedFilter(feedSource, categoryFilter);
  if (filterMenuOpen && (!screenActive || !showFeedFilter)) setFilterMenuOpen(false);
  const activeFeedFilterMenuGroups = showFeedFilter ? feedFilterMenuGroupsFor(feedSource) : [];
  const feedTabOptions = useMemo(() => ({ labelStyle: styles.feedSourceLabel }), [styles.feedSourceLabel]);
  const canChangeFeedSelection = useLatestCallback(() => screenActive && isRouteFocused?.() !== false);
  const requestFeedLoadMore = useCallback(
    (source: 'button' | 'scroll', offsetY = 0) => {
      if (
        !feedHasMore ||
        firstPageReadFailed ||
        busy ||
        refreshing ||
        loadingMore ||
        (source === 'scroll' && feedManualContinuation)
      ) {
        return;
      }
      const request = pageRequests.begin(feedPage + 1, source, offsetY);
      if (!request) return;
      const settle = (failed: boolean) => pageRequests.settle(request, failed);
      void Promise.resolve(onLoadMore()).then(
        (outcome) => settle(outcome === 'failed'),
        () => settle(true)
      );
    },
    [
      busy,
      feedHasMore,
      feedManualContinuation,
      feedPage,
      firstPageReadFailed,
      loadingMore,
      onLoadMore,
      pageRequests,
      refreshing
    ]
  );

  const supportsNewTopics = feedSource === 'linuxdo' && feedFilter === 'latest';
  const existing = headersOnLeave?.visit === listVisit ? headersOnLeave : undefined;
  const showNewTopics =
    existing?.news !== false && Boolean(newTopics?.count || newTopics?.retryLabel || newTopics?.loading);
  const showPinRetry = existing?.retry !== false && pinIndex === 'incomplete' && !firstPageReadFailed;
  const updateNewTopicsPosition = useVisitCallback(listVisit, (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (!supportsNewTopics) return;
    // Neither banner may appear above a reader who has already scrolled into the list.
    // A fling can reach the top between two throttled samples. Its end event has the final position.
    if (event.nativeEvent.contentOffset.y <= 1) setHeadersOnLeave(undefined);
    else if (!existing) setHeadersOnLeave({ visit: listVisit, news: showNewTopics, retry: showPinRetry });
  });
  const handleScroll = useVisitCallback(listVisit, (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const offsetY = Math.max(0, event.nativeEvent.contentOffset.y);
    updateNewTopicsPosition(event);
    updateCreateActionForScroll(event);
    if (shouldLoadMoreFeedFromScroll(event.nativeEvent)) {
      requestFeedLoadMore('scroll', offsetY);
    }
  });

  const handleScrollBeginDrag = useCallback(() => {
    pageRequests.dragged();
  }, [pageRequests]);

  useEffect(() => {
    if (!busy && !loadingMore) {
      pageRequests.observedIdle();
    }
  }, [busy, loadingMore, pageRequests]);

  useEffect(() => {
    if (loadMoreFailureSignal > 0) {
      pageRequests.failureObserved();
    }
  }, [loadMoreFailureSignal, pageRequests]);

  const scrollFeedToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    setHeadersOnLeave(undefined);
    resetCreateAction();
  }, [listRef, resetCreateAction]);

  const commitFeedSelectionChange = useCallback(
    (commit: () => void) => {
      if (!canChangeFeedSelection()) return;
      scrollFeedToTop();
      commit();
      requestAnimationFrame(scrollFeedToTop);
    },
    [canChangeFeedSelection, scrollFeedToTop]
  );

  useEffect(() => {
    pageRequests.reset();
  }, [categoryFilter, feedFilter, feedSource, readingFilter, pageRequests]);

  const changeFeedSourceValue = useCallback(
    (value: string) => {
      const next = enabledFeedSourceItems.find((item) => item.value === value);
      if (!next || next.value === feedSource) {
        return;
      }
      setFilterMenuOpen(false);
      onFeedSourceChange(next.value);
    },
    [enabledFeedSourceItems, feedSource, onFeedSourceChange]
  );
  const changeFeedSourceFromPager = useCallback(
    (index: number) => {
      const next = enabledFeedSourceItems[index];
      if (next) {
        changeFeedSourceValue(next.value);
      }
    },
    [changeFeedSourceValue, enabledFeedSourceItems]
  );
  const changeReadingFilter = useCallback(
    (value: string) => {
      const next = value as ReadingFilter;
      if (next !== readingFilter) {
        commitFeedSelectionChange(() => onReadingFilterChange(next));
      }
    },
    [commitFeedSelectionChange, onReadingFilterChange, readingFilter]
  );
  const changeCategoryFilter = useCallback(
    (value: string) => {
      if (value !== categoryFilter) {
        commitFeedSelectionChange(() => onCategoryChange(value));
      }
    },
    [categoryFilter, commitFeedSelectionChange, onCategoryChange]
  );
  const toggleFeedFilterMenu = useCallback(() => {
    setFilterMenuOpen((current) => !current);
  }, []);
  const closeFeedFilterMenu = useCallback(() => {
    setFilterMenuOpen(false);
  }, []);
  const changeFeedFilter = useCallback(
    (value: SourceFeedFilter) => {
      if (!canChangeFeedSelection()) return;
      setFilterMenuOpen(false);
      if (value !== feedFilter) {
        commitFeedSelectionChange(() => onFeedFilterChange(value));
      }
    },
    [canChangeFeedSelection, commitFeedSelectionChange, feedFilter, onFeedFilterChange]
  );
  const highlighted = newTopics?.highlighted;
  const renderTopicItem = useCallback<ListRenderItem<Topic>>(
    ({ index, item: topic }) => (
      <>
        <TopicListCard
          topicStateIndex={topicStateIndex}
          showPinned
          showSource={feedSource === 'all'}
          testID={index === 0 ? 'feed-topic-first' : `feed-row-${topicKey(topic)}`}
          topic={topic}
          onOpenTopic={onOpenTopic}
        />
        {highlighted?.has(topic.id) ? <View pointerEvents="none" style={styles.newTopicHighlight} /> : null}
      </>
    ),
    [feedSource, highlighted, onOpenTopic, styles, topicStateIndex]
  );
  const renderFeedFilterItem = useCallback(
    (item: { value: SourceFeedFilter; label: string }, last: boolean) => {
      const active = item.value === feedFilter;
      return (
        <PopupMenuItem
          key={item.value}
          compact
          label={item.label}
          last={last}
          selected={active}
          onPress={() => changeFeedFilter(item.value)}
        />
      );
    },
    [changeFeedFilter, feedFilter]
  );
  const feedFilterMenu = filterMenuOpen ? (
    <PopupMenu
      accessibilityLabel="关闭列表筛选菜单"
      scrollable
      placementStyle={[styles.linuxDoFilterMenu, { top: sourceHeaderHeight + secondaryHeaderHeight }]}
      visible
      onRequestClose={closeFeedFilterMenu}
    >
      {activeFeedFilterMenuGroups.map((group, groupIndex) => (
        <View key={group.title || `group-${groupIndex}`}>
          {group.title ? <Text style={styles.linuxDoFilterMenuSectionText}>{group.title}</Text> : null}
          {group.items.map((item, itemIndex) =>
            renderFeedFilterItem(
              item,
              groupIndex === activeFeedFilterMenuGroups.length - 1 && itemIndex === group.items.length - 1
            )
          )}
        </View>
      ))}
    </PopupMenu>
  ) : null;
  const feedEmptyText =
    readingFilter !== 'all' || Boolean(categoryFilter) || feedSource !== 'all' ? '当前筛选没有匹配主题' : '暂无主题';
  const renderFeedLoadingScene = useCallback(
    ({ route }: { route: { key: string } }) => (
      <View
        testID="feed-loading-scene"
        style={[styles.content, { paddingTop: sourceHeaderHeight + secondaryHeaderHeight }]}
      >
        <FeedRouteFocused.Consumer>
          {(focused) => (
            <FeedListPlaceholder
              label="加载中"
              animating={focused && route.key === feedSource}
              fillHeight={pagerHeight - sourceHeaderHeight - secondaryHeaderHeight}
            />
          )}
        </FeedRouteFocused.Consumer>
      </View>
    ),
    [styles, sourceHeaderHeight, secondaryHeaderHeight, feedSource, pagerHeight]
  );
  const renderFeedScene = useCallback(
    ({ route }: { route: { key: string } }) => {
      const activeSource = route.key === feedSource;
      const loadingScene = renderFeedLoadingScene({ route });
      const retrySources = failedFeedSources?.filter(
        (source) => !(source === 'linuxdo' && onVerifyLinuxDo) && !(source === 'yaohuo' && accountRecovery)
      );
      const localRecovery = accountRecovery && visibleFeedItems.length > 0;
      const retry = firstPageReadFailed ? (
        <RecoverableEmptyState
          message={feedOutcomeKind === 'auth' ? '需要登录或验证，请完成后重试。' : '主题读取失败，请重试。'}
          actionLabel="重试"
          onAction={onRefresh}
        />
      ) : null;
      return (
        <View style={styles.content}>
          {activeSource && showList ? (
            <FlashList
              renderScrollComponent={ScrollView}
              nativeID={transitionTargets.feedList}
              suppressScrollbarOnReveal
              testID={
                !busy && feedOutcomeKind
                  ? `feed-outcome-${feedOutcomeKind}-${feedSource}-${feedFilter ?? 'default'}`
                  : undefined
              }
              ref={listRef}
              accessibilityElementsHidden={showLoadingCover}
              importantForAccessibility={showLoadingCover ? 'no-hide-descendants' : 'auto'}
              pointerEvents={showLoadingCover ? 'none' : 'auto'}
              style={styles.content}
              contentContainerStyle={[
                styles.feedListContentInner,
                {
                  paddingTop: sourceHeaderHeight + secondaryHeaderHeight,
                  paddingBottom: Math.max(96, bottomBarHeight + 16)
                }
              ]}
              data={visibleFeedItems}
              extraData={newTopics?.highlighted}
              keyExtractor={topicKey}
              keyboardShouldPersistTaps="handled"
              nestedScrollEnabled={false}
              refreshControl={
                allSourcesDisabled ? undefined : (
                  <RefreshControl
                    enabled={!busy || visibleFeedItems.length > 0}
                    refreshing={refreshing && !busy}
                    onRefresh={onRefresh}
                    colors={[theme.primary]}
                    tintColor={theme.primary}
                    progressViewOffset={sourceHeaderHeight + secondaryHeaderHeight}
                  />
                )
              }
              onScroll={handleScroll}
              onLoad={onFeedListLoad}
              onCommitLayoutEffect={showLoadingCover && visibleFeedItems.length ? onFeedRowsLayout : undefined}
              onScrollBeginDrag={handleScrollBeginDrag}
              onScrollEndDrag={supportsNewTopics ? updateNewTopicsPosition : undefined}
              onMomentumScrollEnd={supportsNewTopics ? updateNewTopicsPosition : undefined}
              scrollEventThrottle={supportsNewTopics ? 16 : 64}
              {...FEED_LIST_PERFORMANCE_PROPS}
              ListHeaderComponent={
                supportsNewTopics && (showNewTopics || showPinRetry) ? (
                  <>
                    {showNewTopics && newTopics ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ busy: newTopics.loading }}
                        disabled={newTopics.disabled || newTopics.loading || refreshing || loadingMore || busy}
                        onPress={() => canChangeFeedSelection() && newTopics.onPress()}
                        android_ripple={{ color: theme.line }}
                        style={styles.newTopicsBanner}
                      >
                        <Text accessibilityLiveRegion="polite" style={styles.newTopicsLabel}>
                          {newTopics.loading
                            ? '正在加载新帖…'
                            : (newTopics.retryLabel ?? `查看 ${newTopics.count} 个新帖`)}
                        </Text>
                      </Pressable>
                    ) : null}
                    {showPinRetry ? (
                      <AppButton
                        compact
                        variant="ghost"
                        label="置顶未更新，点击重试"
                        disabled={busy || refreshing || loadingMore}
                        onPress={() => canChangeFeedSelection() && onRefresh()}
                      />
                    ) : null}
                  </>
                ) : feedSource === 'nodeseek' && !allSourcesDisabled && carouselTopics?.length ? (
                  <FeedRouteFocused.Consumer>
                    {(focused) => (
                      <NodeSeekFeedCarousel
                        key={`${categoryFilter}:${carouselTopics.map(({ id }) => id).join(',')}`}
                        active={focused && !showLoadingCover}
                        topics={carouselTopics}
                        topicStateIndex={topicStateIndex}
                        width={pagerWidth}
                        onOpenTopic={onOpenTopic}
                      />
                    )}
                  </FeedRouteFocused.Consumer>
                ) : feedSource === 'all' && (onVerifyLinuxDo || retrySources?.length || localRecovery) ? (
                  <View style={styles.feedListFooter}>
                    {onVerifyLinuxDo ? (
                      <AppButton
                        key="verify-linuxdo"
                        testID="feed-verify-linuxdo"
                        compact
                        variant="ghost"
                        label="验证 linux.do"
                        onPress={() => canChangeFeedSelection() && onVerifyLinuxDo()}
                      />
                    ) : null}
                    {localRecovery ? (
                      <>
                        <Text style={styles.pageErrorText}>{accountRecovery.message}</Text>
                        <AppButton
                          compact
                          variant="ghost"
                          label={accountRecovery.actionLabel}
                          onPress={() => canChangeFeedSelection() && accountRecovery.onAction()}
                        />
                      </>
                    ) : null}
                    {retrySources?.map((source) => (
                      <AppButton
                        key={source}
                        compact
                        variant="ghost"
                        label={onRetrySource ? `重试 ${sourceLabel(source)}` : `前往 ${sourceLabel(source)} 重试`}
                        disabled={loadingMore || refreshing}
                        onPress={() => {
                          if (!canChangeFeedSelection()) return;
                          if (onRetrySource) onRetrySource(source);
                          else changeFeedSourceValue(source);
                        }}
                      />
                    ))}
                  </View>
                ) : null
              }
              ListEmptyComponent={
                <View testID="feed-empty-state" onLayout={handleInitialListLoad}>
                  {allSourcesDisabled ? (
                    <NoContentSourcesState onManage={onManageContentSources} />
                  ) : accountRecovery ? (
                    <RecoverableEmptyState {...accountRecovery} />
                  ) : feedFailed ? (
                    retry
                  ) : (
                    <EmptyText text={feedEmptyText} />
                  )}
                </View>
              }
              ListFooterComponent={
                feedHasMore && !firstPageReadFailed ? (
                  <View style={styles.feedListFooter}>
                    {loadMoreErrorMessage && !loadingMore && !refreshing ? (
                      <Text accessibilityLiveRegion="polite" style={styles.pageErrorText}>
                        {loadMoreErrorMessage}
                      </Text>
                    ) : null}
                    <AppButton
                      compact
                      variant="ghost"
                      label={
                        loadingMore
                          ? '加载更多中'
                          : `${loadMoreFailureSignal ? '重试加载' : '加载'}第 ${feedPage + 1} 页`
                      }
                      loading={loadingMore}
                      disabled={busy || refreshing || loadingMore}
                      onPress={() => requestFeedLoadMore('button')}
                    />
                  </View>
                ) : visibleFeedItems.length > 0 && !busy && !refreshing ? (
                  firstPageReadFailed ? (
                    retry
                  ) : feedOutcomeKind === 'partial' ? null : feedOutcomeKind ? (
                    <Text testID="feed-end-of-list" style={styles.endOfListText}>
                      已经到底了
                    </Text>
                  ) : feedSource === 'all' ? (
                    <FeedRouteFocused.Consumer>
                      {(focused) => <LoadingState compact text="加载其他来源" animating={focused} />}
                    </FeedRouteFocused.Consumer>
                  ) : null
                ) : null
              }
              ItemSeparatorComponent={TopicListSeparator}
              renderItem={renderTopicItem}
            />
          ) : null}
          <FeedRouteFocused.Consumer>
            {(focused) => (
              <LoadingCover
                visible={!activeSource || showLoadingCover}
                active={focused && activeSource}
                style={styles.content}
              >
                {loadingScene}
              </LoadingCover>
            )}
          </FeedRouteFocused.Consumer>
        </View>
      );
    },
    [
      busy,
      bottomBarHeight,
      accountRecovery,
      allSourcesDisabled,
      canChangeFeedSelection,
      carouselTopics,
      categoryFilter,
      changeFeedSourceValue,
      failedFeedSources,
      feedEmptyText,
      feedFilter,
      feedFailed,
      feedHasMore,
      feedOutcomeKind,
      firstPageReadFailed,
      feedPage,
      feedSource,
      handleScroll,
      handleScrollBeginDrag,
      showNewTopics,
      showPinRetry,
      supportsNewTopics,
      updateNewTopicsPosition,
      listRef,
      loadMoreErrorMessage,
      loadMoreFailureSignal,
      loadingMore,
      newTopics,
      handleInitialListLoad,
      onFeedListLoad,
      onFeedRowsLayout,
      showList,
      showLoadingCover,
      onManageContentSources,
      onOpenTopic,
      onRefresh,
      onRetrySource,
      onVerifyLinuxDo,
      pagerWidth,
      refreshing,
      renderFeedLoadingScene,
      renderTopicItem,
      requestFeedLoadMore,
      styles,
      sourceHeaderHeight,
      secondaryHeaderHeight,
      theme,
      topicStateIndex,
      visibleFeedItems
    ]
  );

  const categoryRails = useMemo(() => {
    function renderCategoryRail({ value: routeSource }: { value: FeedSource }) {
      const active = routeSource === feedSource;
      const routeCategory = active ? categoryFilter : '';
      const routeFilter = active
        ? feedFilter
        : routeSource !== 'all' && isFeedFilterSource(routeSource)
          ? feedFilters[routeSource]
          : undefined;
      const routeShowsFilter = shouldUseFeedFilter(routeSource, routeCategory);
      const categoryItems = categoryGroups.get(routeSource) ?? [];
      const filterLabel = routeShowsFilter ? feedFilterLabel(routeSource, routeFilter) : '';
      return (
        <View
          key={routeSource}
          testID={`feed-secondary-${routeSource}`}
          style={[styles.feedSecondaryHeader, { width: pagerWidth }]}
          onLayout={(event) => {
            if (active) setSecondaryHeaderHeight(event.nativeEvent.layout.height);
          }}
          pointerEvents={active ? 'auto' : 'none'}
          accessibilityElementsHidden={!active}
          importantForAccessibility={active ? 'auto' : 'no-hide-descendants'}
        >
          {shouldUseReadingFilter(routeSource) ? (
            <PillRail
              variant="subtabs"
              disabled={!active}
              items={feedReadingFilterItems}
              value={readingFilter}
              onChange={(value) => {
                if (active) changeReadingFilter(value);
              }}
            />
          ) : (
            <View style={routeShowsFilter ? styles.feedSecondaryRow : undefined}>
              <View style={routeShowsFilter ? styles.feedCategoryRailSlot : undefined}>
                <PillRail
                  variant="subtabs"
                  disabled={!active}
                  items={categoryItems}
                  value={routeCategory}
                  resetScrollKey={Number(active)}
                  onChange={(value) => {
                    if (active) changeCategoryFilter(value);
                  }}
                />
              </View>
              {routeShowsFilter ? (
                <Pressable
                  testID={active ? 'feed-list-filter' : undefined}
                  accessibilityRole="button"
                  accessibilityLabel="列表筛选"
                  accessibilityValue={{ text: filterLabel }}
                  accessibilityState={{ disabled: !active, expanded: active && filterMenuOpen }}
                  disabled={!active}
                  style={styles.linuxDoFilterButton}
                  onPress={() => {
                    if (active) toggleFeedFilterMenu();
                  }}
                >
                  <Text style={styles.linuxDoFilterButtonText} numberOfLines={1}>
                    {filterLabel}
                  </Text>
                  <ChevronDown
                    accessible={false}
                    size={14}
                    color={styles.linuxDoFilterButtonText.color}
                    strokeWidth={1.8}
                  />
                </Pressable>
              ) : null}
            </View>
          )}
        </View>
      );
    }
    return enabledFeedSourceItems.map(renderCategoryRail);
  }, [
    enabledFeedSourceItems,
    feedSource,
    categoryFilter,
    feedFilter,
    feedFilters,
    categoryGroups,
    styles,
    pagerWidth,
    readingFilter,
    changeReadingFilter,
    changeCategoryFilter,
    filterMenuOpen,
    toggleFeedFilterMenu
  ]);

  const renderFeedTabBar = useCallback(
    (props: TabBarProps<{ key: string }>) => (
      <>
        <View
          testID="feed-primary-header"
          style={styles.feedFixedHeader}
          onLayout={(event) => setSourceHeaderHeight(event.nativeEvent.layout.height)}
        >
          <TabBar
            {...props}
            onTabPress={({ preventDefault }) => {
              if (!canChangeFeedSelection()) preventDefault();
            }}
            scrollEnabled
            gap={22}
            activeColor={theme.primary}
            inactiveColor={theme.muted}
            pressColor="transparent"
            pressOpacity={1}
            style={styles.feedSourceBar}
            tabStyle={styles.feedSourceTab}
            indicatorStyle={styles.feedSourceIndicator}
            contentContainerStyle={styles.feedSourceRail}
          />
        </View>
        <View testID="feed-category-viewport" style={[styles.feedCategoryViewport, { top: sourceHeaderHeight }]}>
          <NativeAnimated.View
            testID="feed-category-track"
            style={[
              styles.feedCategoryTrack,
              {
                width: categoryRails.length * pagerWidth,
                transform: [
                  { translateX: NativeAnimated.multiply(props.position, I18nManager.isRTL ? pagerWidth : -pagerWidth) }
                ]
              }
            ]}
          >
            {categoryRails}
          </NativeAnimated.View>
        </View>
      </>
    ),
    [canChangeFeedSelection, categoryRails, pagerWidth, sourceHeaderHeight, styles, theme]
  );

  const onPageLayout = useStartupPageLayout();
  return (
    <View style={styles.content} onLayout={onPageLayout}>
      {feedFilterMenu}
      <FeedRouteFocused.Provider value={screenActive}>
        {/* The bar and the create action sample the stationary viewport, including during page transitions. */}
        <NavigationBackdropTarget active={screenActive} setLocalTarget={setBackdropView}>
          <FeedPager
            animationEnabled={false}
            style={styles.feedPager}
            initialLayout={feedInitialLayout}
            lazy
            lazyPreloadDistance={1}
            renderLazyPlaceholder={renderFeedLoadingScene}
            navigationState={feedNavigationState}
            commonOptions={feedTabOptions}
            renderScene={renderFeedScene}
            renderTabBar={renderFeedTabBar}
            onSwipeStart={closeFeedFilterMenu}
            onIndexChange={changeFeedSourceFromPager}
          />
        </NavigationBackdropTarget>
      </FeedRouteFocused.Provider>
      {onCreateTopic && creationAvailable ? (
        <Animated.View
          testID="feed-create-topic-action"
          needsOffscreenAlphaCompositing
          style={[
            styles.feedFloatingActions,
            { bottom: Math.max(styles.feedFloatingActions.bottom, bottomBarHeight + 16) },
            createActionAnimation
          ]}
          pointerEvents={createActionHidden ? 'none' : 'box-none'}
          accessibilityElementsHidden={createActionHidden}
          importantForAccessibility={createActionHidden ? 'no-hide-descendants' : 'auto'}
        >
          <FloatingIconButton
            backdrop={<NavigationGlass accent backdropView={backdropView} cropToViewport pauseWhenHidden />}
            icon={SquarePen}
            label="发帖"
            disabled={createActionHidden}
            onPress={onCreateTopic}
          />
        </Animated.View>
      ) : null}
    </View>
  );
});
