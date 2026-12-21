import { useMemo } from 'react';
import type { useReaderRuntime } from '../useReaderRuntime';
import type { AccountRuntime as Account } from '@/features/account/accountCapabilities';
import type { createAccountSurfaceOpener } from '@/features/account/openAccountSurface';
import type { FeedRouteRuntimeValue } from '@/features/feed/FeedRoute';
import type { LibraryRouteRuntimeValue } from '@/features/library/LibraryRouteRuntime';
import type { SearchRouteRuntimeValue } from '@/features/search/SearchRouteRuntime';
import type { UserRouteRuntimeValue } from '@/features/user/UserRouteRuntime';
import type { NotificationRouteRuntimeValue } from '@/features/notifications/NotificationRouteRuntime';

type ReadingInputs = {
  enabledSources: FeedRouteRuntimeValue['enabledSources'];
  read: Pick<Account['read'], 'readGateway' | 'reconcileAccountStatus' | 'accountSessionViewModels'>;
  recovery: Pick<
    FeedRouteRuntimeValue['account'],
    'requestNodeSeekVerification' | 'showLinuxDoVerification' | 'requestYaohuoVerification' | 'showYaohuoLogin'
  >;
  surfaces: Pick<Account['hosts']['surfaces'], 'linuxdo' | 'nodeseek' | 'yaohuo'>;
  linuxDoVerificationVisible: boolean;
  openAccountSurface: ReturnType<typeof createAccountSurfaceOpener>;
  readerContext: UserRouteRuntimeValue['reader'];
  reader: Pick<
    ReturnType<typeof useReaderRuntime>,
    'readerData' | 'readerDataLoaded' | 'readerDataRef' | 'commitReaderData'
  >;
  notifications: Pick<NotificationRouteRuntimeValue, 'identityKeys' | 'activeSources'>;
  onFeedInitialContentReady: FeedRouteRuntimeValue['onInitialContentReady'];
  notify: FeedRouteRuntimeValue['notify'];
  topicStateIndex: FeedRouteRuntimeValue['topicStateIndex'];
};

function readingGateways({
  getReadPlan,
  getReadPlans,
  getCategories,
  reading,
  getReadingBatch,
  getFeed,
  watchLinuxDoNewTopics,
  getLinuxDoNewTopics,
  resolveNodeSeekUser,
  getUserDetails,
  getUserTopics,
  getUserReplies,
  searchTopics,
  searchSemanticTopics,
  searchTagOptions,
  searchUserOptions
}: ReadingInputs['read']['readGateway']) {
  const plans = { getReadPlan, getReadPlans };
  return {
    feed: { ...plans, getCategories, getFeed, reading, watchLinuxDoNewTopics, getLinuxDoNewTopics },
    search: { ...plans, getCategories, searchTopics, searchSemanticTopics, searchTagOptions, searchUserOptions },
    user: { ...plans, resolveNodeSeekUser, getUserDetails, getUserTopics, getUserReplies },
    library: { getReadingBatch, reading }
  };
}

export function useReadingRoutes({
  enabledSources,
  read: { readGateway, reconcileAccountStatus, accountSessionViewModels },
  recovery,
  surfaces: { linuxdo: linuxDoSurface, nodeseek: showNodeSeekPanel, yaohuo: showYaohuoPanel },
  linuxDoVerificationVisible: showLinuxDoPanel,
  openAccountSurface,
  readerContext,
  reader: { readerData, readerDataLoaded, readerDataRef, commitReaderData },
  notifications,
  onFeedInitialContentReady,
  notify,
  topicStateIndex
}: ReadingInputs) {
  const readerView = readerContext.data;
  const messagingIdentity = notifications.identityKeys.nodeseek;
  const messagingAvailable = notifications.activeSources.includes('nodeseek');
  const gateways = useMemo(() => readingGateways(readGateway), [readGateway]);

  const userRouteRuntime = useMemo<UserRouteRuntimeValue>(
    () => ({
      enabledSources,
      account: {
        ...recovery,
        readGateway: gateways.user,
        openLogin: openAccountSurface,
        reconcileAccountStatus
      },
      nodeSeekMessaging: {
        identityKey: messagingIdentity,
        available: messagingAvailable
      },
      notify,
      reader: readerContext,
      topicStateIndex
    }),
    [
      recovery,
      gateways.user,
      openAccountSurface,
      readerContext,
      enabledSources,
      messagingIdentity,
      messagingAvailable,
      notify,
      reconcileAccountStatus,
      topicStateIndex
    ]
  );

  const feedRouteRuntime = useMemo<Omit<FeedRouteRuntimeValue, 'catalogCategories'>>(
    () => ({
      enabledSources,
      account: {
        ...recovery,
        readGateway: gateways.feed,
        accountSurfaceActive: linuxDoSurface || showNodeSeekPanel || showYaohuoPanel
      },
      notify,
      reader: {
        data: readerView,
        loaded: readerDataLoaded
      },
      onInitialContentReady: onFeedInitialContentReady,
      topicStateIndex
    }),
    [
      recovery,
      gateways.feed,
      enabledSources,
      onFeedInitialContentReady,
      notify,
      readerView,
      readerDataLoaded,
      linuxDoSurface,
      showNodeSeekPanel,
      showYaohuoPanel,
      topicStateIndex
    ]
  );

  const searchRouteRuntime = useMemo<Omit<SearchRouteRuntimeValue, 'catalogCategories'>>(
    () => ({
      enabledSources,
      account: {
        ...recovery,
        readGateway: gateways.search,
        linuxDoVerificationVisible: showLinuxDoPanel,
        reconcileAccountStatus,
        sessionViewModels: accountSessionViewModels
      },
      notify,
      topicStateIndex
    }),
    [
      recovery,
      gateways.search,
      enabledSources,
      accountSessionViewModels,
      notify,
      reconcileAccountStatus,
      showLinuxDoPanel,
      topicStateIndex
    ]
  );

  const libraryRouteRuntime = useMemo<LibraryRouteRuntimeValue>(
    () => ({
      readingGateway: gateways.library,
      enabledSources,
      notify,
      reader: {
        commit: commitReaderData,
        data: readerData,
        dataRef: readerDataRef,
        loaded: readerDataLoaded
      },
      topicStateIndex
    }),
    [
      gateways.library,
      commitReaderData,
      enabledSources,
      notify,
      readerData,
      readerDataLoaded,
      readerDataRef,
      topicStateIndex
    ]
  );

  return { userRouteRuntime, feedRouteRuntime, searchRouteRuntime, libraryRouteRuntime };
}
