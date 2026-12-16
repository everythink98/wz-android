import { isTopicCreationSource, type Source } from '@/domain/forum/sourceCatalog';
import { useCallback, useRef } from 'react';
import { CommonActions, useIsFocused, useNavigation, useScrollToTop } from '@react-navigation/native';
import type { FlashListRef } from '@shopify/flash-list';
import type { Category, Topic } from '@/domain/forum/models';
import type { TopicListItemStateSource } from '@/domain/forum/topicListItemState';
import type { ReaderView } from '@/domain/reader/readerRecordState';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ReadGateway } from '@/sources/readGateway';
import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import { dispatchFocusedRoute, useTopicListNavigation } from '@/ui/navigation/appRouteActions';
import { FeedScreen } from './FeedScreen';
import { useFeedController } from './useFeedController';

export type FeedRouteRuntimeValue = {
  enabledSources: Source[];
  enabledSourcesKey: string;
  account: {
    linuxDoVerificationVisible: boolean;
    nodeSeekVerificationVisible: boolean;
    yaohuoVerificationVisible: boolean;
    readGateway: ReadGateway;
    requestNodeSeekVerification: (message: string, recovery?: ReadRecovery) => void;
    sessionEpochs: ForumSessionEpochs;
    showLinuxDoVerification: (message?: string, recovery?: ReadRecovery) => void | boolean | Promise<void | boolean>;
    showYaohuoLogin: (message?: string, recovery?: ReadRecovery) => void;
  };
  catalogCategories: Category[];
  notify: (message: string) => void;
  onInitialContentReady: () => void;
  topicStateIndex: TopicListItemStateSource;
  reader: {
    data: ReaderView;
    loaded: boolean;
  };
};

const { Provider: FeedRouteRuntimeProvider, useRuntime: useFeedRouteRuntime } =
  createRouteRuntime<FeedRouteRuntimeValue>('FeedRouteRuntimeProvider');
export { FeedRouteRuntimeProvider };

export function FeedRoute() {
  const runtime = useFeedRouteRuntime();
  const feedLayoutKey = runtime.enabledSources.join('|');
  const active = useIsFocused();
  const navigation = useNavigation();
  const listRef = useRef<FlashListRef<Topic> | null>(null);
  useScrollToTop(listRef);
  const isAtTop = useCallback(
    () => navigation.isFocused() && listRef.current?.getAbsoluteLastScrollOffset() === 0,
    [navigation]
  );
  const controller = useFeedController({
    active,
    isAtTop,
    enabledSources: runtime.enabledSources,
    enabledSourcesKey: runtime.enabledSourcesKey,
    feedLayoutKey,
    catalogCategories: runtime.catalogCategories,
    sessionEpochs: runtime.account.sessionEpochs,
    linuxDoVerificationActive: runtime.account.linuxDoVerificationVisible,
    nodeSeekVerificationActive: runtime.account.nodeSeekVerificationVisible,
    yaohuoVerificationActive: runtime.account.yaohuoVerificationVisible,
    notify: runtime.notify,
    readerData: runtime.reader.data,
    readerDataLoaded: runtime.reader.loaded,
    showLinuxDoVerification: runtime.account.showLinuxDoVerification,
    showNodeSeekVerification: runtime.account.requestNodeSeekVerification,
    showYaohuoLogin: runtime.account.showYaohuoLogin,
    readGateway: runtime.account.readGateway
  });
  const { feedAllowsRemotePagination, loadFeed } = controller;
  const loadMore = useCallback(() => {
    if (feedAllowsRemotePagination) return loadFeed();
  }, [feedAllowsRemotePagination, loadFeed]);
  const { openTopic, manageContentSources } = useTopicListNavigation(navigation);
  const createTopic = useCallback(() => {
    const source = controller.feedSource;
    dispatchFocusedRoute(
      navigation,
      CommonActions.navigate('TopicComposer', {
        kind: 'create',
        ...(isTopicCreationSource(source) ? { initialSource: source } : {})
      })
    );
  }, [controller.feedSource, navigation]);

  return (
    <FeedScreen
      key={feedLayoutKey}
      active={active}
      isRouteFocused={navigation.isFocused}
      onCreateTopic={createTopic}
      busy={controller.feedBusy}
      categories={controller.feedCategories}
      categoryFilter={controller.categoryFilter}
      feedHasMore={controller.activeFeedState.hasMore && controller.feedAllowsRemotePagination}
      feedManualContinuation={controller.activeFeedState.manualContinuation}
      feedItems={controller.shownFeedItems}
      feedScope={controller.feedScope}
      newTopics={controller.newTopics}
      carouselTopics={controller.carouselTopics}
      feedOutcomeKind={controller.feedOutcomeKind}
      feedRefreshFailed={controller.feedRefreshFailed}
      feedPage={controller.activeFeedState.page}
      feedSource={controller.feedSource}
      feedFilter={controller.feedFilter}
      feedFilters={controller.feedFilters}
      enabledFeedSources={controller.enabledFeedSources}
      failedFeedSources={controller.failedFeedSources}
      loadMoreFailureSignal={controller.activeFeedState.loadMoreFailureSignal}
      loadMoreErrorMessage={controller.activeFeedState.loadMoreErrorMessage}
      loadingMore={controller.activeFeedState.loadingMore}
      topicStateIndex={runtime.topicStateIndex}
      readingFilter={controller.readingFilter}
      refreshing={controller.activeFeedState.refreshing}
      scrollRef={listRef}
      onCategoryChange={controller.setCategoryFilter}
      onFeedSourceChange={controller.changeFeedSource}
      onManageContentSources={manageContentSources}
      onFeedFilterChange={controller.setFeedFilter}
      onInitialContentReady={runtime.onInitialContentReady}
      onLoadMore={loadMore}
      onOpenTopic={openTopic}
      onReadingFilterChange={controller.setReadingFilter}
      onRefresh={controller.refreshFeed}
      onVerifyLinuxDo={controller.verifyLinuxDoFeed}
    />
  );
}
