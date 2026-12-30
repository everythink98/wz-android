import { useLayoutEffect, useMemo, useState } from 'react';
import { createTopicListItemStateIndex, createTopicListItemStateStore } from '@/domain/forum/topicListItemState';
import { useDiscourseVisited } from '@/forum/useDiscourseVisited';
import type { useReaderRuntime } from '../useReaderRuntime';
import type { AccountRuntime as Account } from '@/features/account/accountCapabilities';
import type { createAccountSurfaceOpener } from '@/features/account/openAccountSurface';
import type { FeedRouteRuntimeValue } from '@/features/feed/FeedRoute';
import type { LibraryRouteRuntimeValue } from '@/features/library/LibraryRouteRuntime';
import type { SearchRouteRuntimeValue } from '@/features/search/SearchRouteRuntime';
import type { UserRouteRuntimeValue } from '@/features/user/UserRouteRuntime';
import type { NotificationRouteRuntimeValue } from '@/features/notifications/NotificationRouteRuntime';

type ReadingInputs = {
  availableNetwork?: string | null;
  enabledSources: FeedRouteRuntimeValue['enabledSources'];
  read: Pick<
    Account['read'],
    | 'readGateway'
    | 'reconcileAccountStatus'
    | 'accountSessionViewModels'
    | 'checkRestoredAccount'
    | 'sessionsReady'
    | 'retrySiteRestore'
  >;
  hosts: Pick<Account['hosts'], 'requestReadVerification' | 'showYaohuoLogin'>;
  accountSurfaceActive: boolean;
  linuxDoVerificationVisible: boolean;
  openAccountSurface: ReturnType<typeof createAccountSurfaceOpener>;
  reader: Pick<
    ReturnType<typeof useReaderRuntime>,
    'readerData' | 'readerDataLoaded' | 'readerDataRef' | 'commitReaderData'
  >;
  notifications: Pick<NotificationRouteRuntimeValue, 'identityKeys' | 'activeSources'>;
  onFeedInitialContentReady: FeedRouteRuntimeValue['onInitialContentReady'];
  notify: FeedRouteRuntimeValue['notify'];
};

function readingGateways({
  getReadPlan,
  getCategories,
  reading,
  getReadingBatch,
  getFeed,
  prepareRestoredFeed,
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
  return {
    feed: {
      getReadPlan,
      getCategories,
      getFeed,
      prepareRestoredFeed,
      reading,
      watchLinuxDoNewTopics,
      getLinuxDoNewTopics
    },
    search: { getReadPlan, getCategories, searchTopics, searchSemanticTopics, searchTagOptions, searchUserOptions },
    user: { getReadPlan, resolveNodeSeekUser, getUserDetails, getUserTopics, getUserReplies },
    library: { getReadingBatch, reading }
  };
}

export function useReadingRoutes({
  availableNetwork,
  enabledSources,
  read: {
    readGateway,
    reconcileAccountStatus,
    accountSessionViewModels,
    checkRestoredAccount,
    sessionsReady,
    retrySiteRestore
  },
  hosts: { requestReadVerification, showYaohuoLogin },
  accountSurfaceActive,
  linuxDoVerificationVisible: showLinuxDoPanel,
  openAccountSurface,
  reader: { readerData, readerDataLoaded, readerDataRef, commitReaderData },
  notifications,
  onFeedInitialContentReady,
  notify
}: ReadingInputs) {
  const {
    favorites,
    history,
    followedUsers,
    settings: { listDensity }
  } = readerData;
  const reading = useDiscourseVisited(readGateway.reading?.scope());
  const cardIndex = useMemo(
    () => createTopicListItemStateIndex({ favorites, history, settings: { listDensity }, reading }),
    [favorites, history, listDensity, reading]
  );
  const [topicStateIndex] = useState(() => createTopicListItemStateStore(cardIndex));
  useLayoutEffect(() => topicStateIndex.setIndex(cardIndex), [cardIndex, topicStateIndex]);
  const userMembership = useMemo(() => ({ followedUsers }), [followedUsers]);
  const feedMembership = useMemo(() => ({ favorites, history }), [favorites, history]);
  const messagingIdentity = notifications.identityKeys.nodeseek;
  const messagingAvailable = notifications.activeSources.includes('nodeseek');
  const yaohuoSession = accountSessionViewModels.yaohuo;
  const gateways = useMemo(() => readingGateways(readGateway), [readGateway]);

  const userRouteRuntime = useMemo<UserRouteRuntimeValue>(
    () => ({
      enabledSources,
      account: {
        requestReadVerification,
        showYaohuoLogin,
        readGateway: gateways.user,
        yaohuoSession,
        openLogin: openAccountSurface,
        reconcileAccountStatus
      },
      nodeSeekMessaging: {
        identityKey: messagingIdentity,
        available: messagingAvailable
      },
      notify,
      reader: { commit: commitReaderData, data: userMembership, dataRef: readerDataRef },
      topicStateIndex
    }),
    [
      requestReadVerification,
      showYaohuoLogin,
      gateways.user,
      yaohuoSession,
      openAccountSurface,
      commitReaderData,
      userMembership,
      readerDataRef,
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
      availableNetwork,
      enabledSources,
      account: {
        requestReadVerification,
        showYaohuoLogin,
        readGateway: gateways.feed,
        sessions: accountSessionViewModels,
        sessionsReady,
        checkRestoredAccount,
        retrySiteRestore,
        accountSurfaceActive
      },
      notify,
      reader: {
        data: feedMembership,
        loaded: readerDataLoaded
      },
      onInitialContentReady: onFeedInitialContentReady,
      topicStateIndex
    }),
    [
      requestReadVerification,
      showYaohuoLogin,
      gateways.feed,
      accountSessionViewModels,
      sessionsReady,
      checkRestoredAccount,
      retrySiteRestore,
      availableNetwork,
      enabledSources,
      onFeedInitialContentReady,
      notify,
      feedMembership,
      readerDataLoaded,
      accountSurfaceActive,
      topicStateIndex
    ]
  );

  const searchRouteRuntime = useMemo<Omit<SearchRouteRuntimeValue, 'catalogCategories'>>(
    () => ({
      enabledSources,
      account: {
        requestReadVerification,
        showYaohuoLogin,
        readGateway: gateways.search,
        linuxDoVerificationVisible: showLinuxDoPanel,
        reconcileAccountStatus,
        sessionViewModels: accountSessionViewModels
      },
      notify,
      topicStateIndex
    }),
    [
      requestReadVerification,
      showYaohuoLogin,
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
