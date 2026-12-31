import { useMemo } from 'react';
import { useTopicListItemStates } from '@/forum/useTopicListItemStates';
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
  const { followedUsers } = readerData;
  const topicStateIndex = useTopicListItemStates(readerData, readGateway.reading?.scope());
  const userMembership = useMemo(() => ({ followedUsers }), [followedUsers]);
  const messagingIdentity = notifications.identityKeys.nodeseek;
  const messagingAvailable = notifications.activeSources.includes('nodeseek');
  const yaohuoSession = accountSessionViewModels.yaohuo;

  const userRouteRuntime = useMemo<UserRouteRuntimeValue>(
    () => ({
      enabledSources,
      account: {
        requestReadVerification,
        showYaohuoLogin,
        readGateway,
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
      readGateway,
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
        readGateway,
        sessions: accountSessionViewModels,
        sessionsReady,
        checkRestoredAccount,
        retrySiteRestore,
        accountSurfaceActive
      },
      notify,
      readerDataLoaded,
      onInitialContentReady: onFeedInitialContentReady,
      topicStateIndex
    }),
    [
      requestReadVerification,
      showYaohuoLogin,
      readGateway,
      accountSessionViewModels,
      sessionsReady,
      checkRestoredAccount,
      retrySiteRestore,
      availableNetwork,
      enabledSources,
      onFeedInitialContentReady,
      notify,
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
        readGateway,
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
      readGateway,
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
      readingGateway: readGateway,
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
      readGateway,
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
