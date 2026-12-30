import { useMemo } from 'react';
import type { AccountRuntime as Account } from '@/features/account/accountCapabilities';
import type { createAccountSurfaceOpener } from '@/features/account/openAccountSurface';
import type { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import type { TopicRouteRuntimeValue } from '@/features/topic/TopicRouteRuntime';
import type { TopicComposerRouteRuntimeValue } from '@/features/topic-composer/TopicComposerRouteRuntime';
import { confirmedNodeSeekUserId } from '@/domain/session/siteSessionState';

type TopicInputs = {
  read: Pick<
    Account['read'],
    | 'readGateway'
    | 'accountSessionViewModels'
    | 'forumSessionEpochs'
    | 'getLinuxDoUserAgent'
    | 'getNodeSeekUserAgent'
    | 'reconcileAccountStatus'
  >;
  write: Account['write'];
  hosts: Pick<
    Account['hosts'],
    'requestReadVerification' | 'showLinuxDoVerification' | 'showYaohuoLogin' | 'beginLinuxDoPacketAuthorization'
  >;
  openAccountSurface: ReturnType<typeof createAccountSurfaceOpener>;
  checkAccount: TopicComposerRouteRuntimeValue['checkAccount'];
  network: Pick<
    ReturnType<typeof useNetworkProxyRuntime>,
    'ensureNetworkProxyReady' | 'networkProxyFetcher' | 'webViewBlockMessage'
  >;
} & Pick<
  TopicRouteRuntimeValue,
  'enabledSources' | 'appActive' | 'contentWidth' | 'entryPrefetch' | 'reader' | 'notify'
>;

export function useTopicRoutes({
  enabledSources,
  appActive,
  contentWidth,
  entryPrefetch,
  reader: readerContext,
  notify,
  read: {
    readGateway,
    accountSessionViewModels,
    forumSessionEpochs,
    getLinuxDoUserAgent,
    getNodeSeekUserAgent,
    reconcileAccountStatus
  },
  write: {
    ensureNodeImageApiKey,
    ensureWritableSession,
    isWritableSessionTicketCurrent,
    onSessionExpired,
    requestAccountRecheck
  },
  hosts: { requestReadVerification, showLinuxDoVerification, showYaohuoLogin, beginLinuxDoPacketAuthorization },
  openAccountSurface,
  checkAccount,
  network: { ensureNetworkProxyReady, networkProxyFetcher, webViewBlockMessage: networkProxyWebViewBlockMessage }
}: TopicInputs) {
  const nodeSeekMediaUserAgent = getNodeSeekUserAgent();
  const effectiveNodeSeekUserId = confirmedNodeSeekUserId(accountSessionViewModels.nodeseek);
  const topicReadGateway = useMemo<TopicRouteRuntimeValue['account']['readGateway']>(
    () => ({
      getReadPlan: readGateway.getReadPlan,
      getReadPlans: readGateway.getReadPlans,
      getTopic: readGateway.getTopic,
      getReplies: readGateway.getReplies,
      getReply: readGateway.getReply,
      getTopicExtras: readGateway.getTopicExtras,
      getYaohuoOpeningPage: readGateway.getYaohuoOpeningPage,
      getTopicReading: readGateway.getTopicReading,
      reading: readGateway.reading,
      getLinuxDoInteractionConfig: readGateway.getLinuxDoInteractionConfig,
      getEmojiUrls: readGateway.getEmojiUrls,
      getYaohuoTopicManagement: readGateway.getYaohuoTopicManagement
    }),
    [readGateway]
  );
  const topicRouteRuntime = useMemo<TopicRouteRuntimeValue>(
    () => ({
      enabledSources,
      entryPrefetch,
      account: {
        requestReadVerification,
        showLinuxDoVerification,
        showYaohuoLogin,
        readGateway: topicReadGateway,
        openLogin: openAccountSurface,
        sessionEpochs: forumSessionEpochs,
        beginLinuxDoPacketAuthorization,
        sessionViewModels: accountSessionViewModels,
        ensureNodeImageApiKey,
        ensureWritableSession,
        isWritableSessionTicketCurrent,
        getLinuxDoUserAgent,
        getNodeSeekUserAgent,
        nodeSeekUserId: effectiveNodeSeekUserId,
        onSessionExpired,
        requestAccountRecheck,
        reconcileAccountStatus
      },
      appActive,
      contentWidth,
      ensureNetworkProxyReady,
      fetcher: networkProxyFetcher,
      networkProxyWebViewBlockMessage,
      nodeSeekMediaUserAgent,
      notify,
      reader: readerContext
    }),
    [
      requestReadVerification,
      showLinuxDoVerification,
      showYaohuoLogin,
      topicReadGateway,
      openAccountSurface,
      forumSessionEpochs,
      readerContext,
      enabledSources,
      accountSessionViewModels,
      appActive,
      beginLinuxDoPacketAuthorization,
      contentWidth,
      effectiveNodeSeekUserId,
      entryPrefetch,
      ensureNetworkProxyReady,
      ensureNodeImageApiKey,
      ensureWritableSession,
      isWritableSessionTicketCurrent,
      getLinuxDoUserAgent,
      networkProxyFetcher,
      networkProxyWebViewBlockMessage,
      nodeSeekMediaUserAgent,
      getNodeSeekUserAgent,
      notify,
      onSessionExpired,
      requestAccountRecheck,
      reconcileAccountStatus
    ]
  );

  const topicComposerRouteRuntime = useMemo<TopicComposerRouteRuntimeValue>(
    () => ({
      enabledSources,
      sessions: accountSessionViewModels,
      sessionEpochs: forumSessionEpochs,
      appActive,
      fetcher: networkProxyFetcher,
      ensureNetworkProxyReady,
      ensureWritableSession,
      isWritableSessionTicketCurrent,
      ensureNodeImageApiKey,
      getUserAgent(source) {
        switch (source) {
          case 'nodeseek':
            return getNodeSeekUserAgent();
          case 'linuxdo':
            return getLinuxDoUserAgent();
          case 'yaohuo':
            return '';
        }
      },
      getEmojiUrls: readGateway.getEmojiUrls,
      getReadPlan: readGateway.getReadPlan,
      getLinuxDoTopicCreationContext: readGateway.getLinuxDoTopicCreationContext,
      getTopicEditContext: readGateway.getTopicEditContext,
      getTopic: readGateway.getTopic,
      onSessionExpired,
      requestAccountRecheck,
      checkAccount,
      openAccount: openAccountSurface,
      notify
    }),
    [
      enabledSources,
      accountSessionViewModels,
      forumSessionEpochs,
      appActive,
      networkProxyFetcher,
      ensureNetworkProxyReady,
      ensureWritableSession,
      isWritableSessionTicketCurrent,
      ensureNodeImageApiKey,
      getNodeSeekUserAgent,
      getLinuxDoUserAgent,
      readGateway.getEmojiUrls,
      readGateway.getReadPlan,
      readGateway.getLinuxDoTopicCreationContext,
      readGateway.getTopicEditContext,
      readGateway.getTopic,
      onSessionExpired,
      requestAccountRecheck,
      checkAccount,
      openAccountSurface,
      notify
    ]
  );

  return { topicRouteRuntime, topicComposerRouteRuntime };
}
