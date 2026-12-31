import { fillSpace } from '@/ui/theme/layout';
import { useReaderStyle } from '@/ui/theme/ReaderStyleProvider';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ImagePreviewItem } from '@/platform/media/imagePreviewCatalog';
import { AppState, Platform, Share, View } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { useQueryClient } from '@tanstack/react-query';
import { removeDeletedYaohuoTopic } from '@/forum/topicViews';
import { NavigationBackdropProvider } from '@/ui/navigation/NavigationGlass';
import { YaohuoTopicOperationSheet } from '@/ui/controls/YaohuoTopicOperationSheet';
import type { YaohuoManagementAction } from '@/domain/forum/yaohuoTopicManagement';
import { yaohuoTopicOperationHandler } from '@/sources/topicActionGateway';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { FlashListRef } from '@shopify/flash-list';
import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';

import { parseStoreLink } from '@/domain/store/store';
import { openHttpUrl } from '@/ui/navigation/openHttpUrl';
import { useForumMediaSessionIdentity } from '@/platform/media/mediaSessionEpoch';
import { isLinuxDoPacketPage } from '@/domain/forum/linuxDoPacket';
import { TopicPacketPage, type TopicPacketPageHandle } from './components/LinuxDoPacketPage';
import { OriginalImageUpgradeBoundary } from '@/platform/media/originalImageLoading';

import { topicKey } from '@/domain/forum/entityKeys';
import { topicSummary } from '@/domain/reader/readerData';
import type { TopicLocationTarget, Topic, TopicDetail, UserReference } from '@/domain/forum/models';
import { confirmedAccountIdentityKey } from '@/domain/session/siteSessionState';

import { ImagePreviewModal } from '@/ui/media/ImagePreviewModal';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useYaohuoReadRestore } from '@/ui/yaohuoReadAccess';
import { dispatchTopicRoute, goBackFromFocusedRoute } from '@/ui/navigation/appRouteActions';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { ContentSourceDisabledState } from '@/ui/controls/FeedbackStates';
import { topicOwnerActions } from './actions/topicActionDecision';
import { useTopicActionsController } from './actions/useTopicActionsController';
import { useImagePreviewController } from './media/useImagePreviewController';
import { useHtmlRenderingController } from './rendering/useHtmlRenderingController';
import { shareTopicWithClipboardFallback } from './shareTopic';
import { TopicScreen } from './TopicScreen';
import { TopicShareSheet } from './components/TopicShareSheet';
import { TopicShareOptions, type TopicShareCopyResult } from './components/TopicShareOptions';
import type { TopicListItem } from './model/topicListModel';
import { standaloneTopicPolls } from '@/domain/forum/topicContentSplit';
import { isTopicAccessNotice } from './model/topicOpeningPresentation';
import { topicEntryVisibility } from './model/topicEntryVisit';
import { hasSameYaohuoTopicLayout } from './model/topicContentIdentity';
import { useTopicController } from './useTopicController';
import { useTopicSessionController } from './useTopicSessionController';
import { TopicRouteBackBoundary } from './useTopicRouteBeforeRemove';
import { useTopicRouteRuntime, type TopicRouteRuntimeValue } from './TopicRouteRuntime';

type TopicRouteProps = NativeStackScreenProps<RootStackParamList, 'Topic'>;
type TopicShareState = ({ kind: 'options'; topic: Topic } | { kind: 'image'; topic: TopicDetail }) & {
  scope: string;
};

function useStableTopicLayoutDetail(topicDetail: TopicDetail | null) {
  const ref = useRef(topicDetail);
  const stable =
    ref.current === topicDetail || hasSameYaohuoTopicLayout(ref.current, topicDetail) ? ref.current : topicDetail;
  useLayoutEffect(() => {
    ref.current = stable;
  }, [stable]);
  return stable;
}

async function copyTopicLink(url: string) {
  if (!(await Clipboard.setStringAsync(url))) throw new Error('无法复制链接，请重试。');
}

async function shareTopicLink(topic: Topic, signal: AbortSignal) {
  let finish = () => {};
  const returnedToApp =
    Platform.OS === 'android'
      ? new Promise<void>((resolve) => {
          let backgrounded = false;
          const subscription = AppState.addEventListener('change', (state) => {
            if (state !== 'active') backgrounded = true;
            else if (backgrounded) finish();
          });
          const release = () => {
            finish = () => {};
            subscription.remove();
            signal.removeEventListener('abort', release);
            resolve();
          };
          finish = release;
          signal.addEventListener('abort', release, { once: true });
        })
      : undefined;
  try {
    if (signal.aborted) return;
    const result = await Share.share({ title: topic.title, message: `${topic.title}\n${topic.url}`, url: topic.url });
    // Android resolves at launch, before the chooser's Activity returns to this screen.
    if (result.action === Share.sharedAction) await returnedToApp;
  } catch (cause) {
    if (!signal.aborted) throw cause;
  } finally {
    finish();
  }
}

export function TopicRoute({ navigation, route }: TopicRouteProps) {
  const runtime = useTopicRouteRuntime();
  const topic = route.params.topic;
  const sourceEnabled = runtime.enabledSources.includes(topic.source);
  if (!sourceEnabled) {
    return <ContentSourceDisabledState source={topic.source} navigation={navigation} />;
  }
  return <EnabledTopicRoute navigation={navigation} route={route} runtime={runtime} />;
}

function EnabledTopicRoute({ navigation, route, runtime }: TopicRouteProps & { runtime: TopicRouteRuntimeValue }) {
  const { settings, theme } = useReaderStyle();
  const queryClient = useQueryClient();
  const focused = useIsFocused();
  const active = focused && runtime.appActive;
  const topic = route.params.topic;
  useYaohuoReadRestore(
    active && topic.source === 'yaohuo' && !!runtime.account.sessionViewModels.yaohuo.restoredAccountPending,
    runtime.account.reconcileAccountStatus
  );
  const topicScrollRef = useRef<FlashListRef<TopicListItem> | null>(null);
  const locationRequestIdRef = useRef(route.params.locationRequestId ?? 0);
  const accountScope =
    topic.source === 'v2ex'
      ? ''
      : JSON.stringify([
          runtime.account.sessionViewModels[topic.source].currentUser?.id?.trim(),
          runtime.account.sessionEpochs[topic.source]
        ]);
  const privateOwner = topic.privateMessageScope;
  const canReadPrivateTopic =
    !privateOwner ||
    (topic.source === 'linuxdo' &&
      privateOwner.identityKey === confirmedAccountIdentityKey(runtime.account.sessionViewModels.linuxdo));
  const displayedTopic = canReadPrivateTopic
    ? privateOwner && privateOwner.sessionEpoch !== runtime.account.sessionEpochs.linuxdo
      ? { ...topic, privateMessageScope: { ...privateOwner, sessionEpoch: runtime.account.sessionEpochs.linuxdo } }
      : topic
    : {
        source: topic.source,
        id: topic.id,
        url: topic.url,
        title: '私信会话',
        author: '',
        createdAt: '',
        isPrivateMessage: true,
        privateMessageScope: privateOwner
      };
  const topicSession = useTopicSessionController({
    notify: runtime.notify,
    topic: displayedTopic,
    accountScope: canReadPrivateTopic ? accountScope : ''
  });
  const {
    state: { replyComposerIntent, replyEditRecovery, selectedTopic },
    commands: { composer: topicComposer, position }
  } = topicSession;
  const openTopicRoute = useCallback(
    (nextTopic: Topic, location?: TopicLocationTarget) => {
      if (navigation.isFocused()) dispatchTopicRoute(() => navigation.push('Topic', { topic: nextTopic, location }));
    },
    [navigation]
  );
  const isSoleTopicRoute = useCallback(
    () =>
      !navigation
        .getState()
        .routes.some(
          (other) =>
            other.key !== route.key &&
            other.name === 'Topic' &&
            other.params &&
            'topic' in other.params &&
            other.params.topic.source === topic.source &&
            other.params.topic.id === topic.id
        ),
    [navigation, route.key, topic.source, topic.id]
  );
  const stableOpenUser = useLatestCallback((user: UserReference) => {
    if (navigation.isFocused()) navigation.push('User', { user });
  });
  const requestTopicLocation = useCallback(
    (location: TopicLocationTarget, origin: 'reader' | 'receipt') => {
      if (!navigation.isFocused()) return;
      if (origin === 'reader') position.interact();
      locationRequestIdRef.current = Math.max(locationRequestIdRef.current, route.params.locationRequestId ?? 0) + 1;
      navigation.setParams({ location, locationRequestId: locationRequestIdRef.current });
    },
    [navigation, position, route.params.locationRequestId]
  );
  const linuxDoSession = runtime.account.sessionViewModels.linuxdo;
  const topicController = useTopicController({
    focused,
    entryPrefetch: runtime.entryPrefetch,
    routeKey: route.key,
    isSoleTopicRoute,
    appActive: runtime.appActive,
    commitReaderData: runtime.reader.commit,
    linuxDoIdentityKey: confirmedAccountIdentityKey(linuxDoSession),
    notify: runtime.notify,
    onRetryIdentityStatus: runtime.account.reconcileAccountStatus,
    onOpenTopic: openTopicRoute,
    onReplyLocationResolved: (target) => requestTopicLocation(target, 'receipt'),
    readerData: runtime.reader.data,
    requestReadVerification: runtime.account.requestReadVerification,
    showYaohuoLogin: runtime.account.showYaohuoLogin,
    readGateway: runtime.account.readGateway,
    location: route.params.location,
    locationRequestId: route.params.locationRequestId,
    topicSession
  });
  const {
    foreground,
    openTopic,
    refreshTopicReplies,
    refreshWholeTopic,
    topicBusy,
    topicDetail,
    topicError,
    topicFavorite,
    topicQueryKey,
    topicReplies
  } = topicController;
  // Related links remain usable after navigating back. A jump changes the
  // current list and its filters, so it belongs to the visit that issued it.
  const openRelatedTopic = useLatestCallback((target: Topic, location?: TopicLocationTarget) => {
    if (!foreground.isCurrent()) return;
    if (location) openTopicRoute(target, location);
    else void openTopic(target);
  });
  const openTopicDestination = useCallback(
    (nextTopic: Topic, location?: TopicLocationTarget) => {
      if (location && nextTopic.source === topic.source && nextTopic.id === topic.id) {
        if (foreground.isCurrent()) requestTopicLocation(location, 'reader');
        return;
      }
      openRelatedTopic(nextTopic, location);
    },
    [foreground, openRelatedTopic, requestTopicLocation, topic.id, topic.source]
  );
  const topicLayoutDetail = useStableTopicLayoutDetail(topicDetail);
  const mediaSessionIdentity = useForumMediaSessionIdentity(topic.source);
  const packetScope = JSON.stringify([topic.source, topic.id, runtime.account.sessionEpochs.linuxdo]);
  const packetPage = useRef<TopicPacketPageHandle>(null);
  const packetUsername = linuxDoSession?.isLoggedIn ? linuxDoSession.currentUser?.username || '' : '';
  const packetViewer = useMemo(
    () => ({
      active: active && !runtime.networkProxyWebViewBlockMessage,
      username: packetUsername,
      revision: topicController.wholeTopicRevision,
      scope: JSON.stringify([packetScope, mediaSessionIdentity])
    }),
    [
      active,
      mediaSessionIdentity,
      packetScope,
      packetUsername,
      runtime.networkProxyWebViewBlockMessage,
      topicController.wholeTopicRevision
    ]
  );
  const openExternalUrl = useCallback(
    (url: string) => {
      if (!navigation.isFocused()) return;
      if (topic.source === 'linuxdo' && isLinuxDoPacketPage(url)) {
        packetPage.current?.open(url);
        return;
      }
      const destination = topic.source === 'linuxdo' ? parseStoreLink(url) : undefined;
      if (destination) {
        navigation.push('LinuxDoStore', destination);
        return;
      }
      openHttpUrl(url, runtime.notify, WebBrowser.openBrowserAsync);
    },
    [navigation, runtime.notify, topic.source]
  );
  const openOriginalUrl = useCallback(
    (url: string) => {
      if (navigation.isFocused()) openHttpUrl(url, runtime.notify);
    },
    [navigation, runtime.notify]
  );
  const currentDetail = topicDetail?.id === topic.id && topicDetail.source === topic.source ? topicDetail : null;
  const authorId = currentDetail?.authorId;
  const { edit, management } = topicOwnerActions(currentDetail, runtime.account.sessionViewModels);
  const managementScope = focused && management ? JSON.stringify([accountScope, management]) : null;
  const [openManagement, setOpenManagement] = useState<{ scope: string; action: YaohuoManagementAction } | null>(null);
  const selectionExpired =
    openManagement?.scope !== managementScope || (openManagement?.action.kind === 'end' && currentDetail?.closed);
  const operation =
    management && openManagement && !selectionExpired
      ? { kind: 'manage' as const, page: management, action: openManagement.action }
      : null;
  useEffect(() => {
    if (openManagement && selectionExpired) setOpenManagement(null);
  }, [selectionExpired, openManagement]);
  const readableDetail = useMemo(
    () => (currentDetail && !isTopicAccessNotice(currentDetail) ? currentDetail : null),
    [currentDetail]
  );
  const readScope = JSON.stringify(topicQueryKey);
  const imagePreviewController = useImagePreviewController({
    beforeSave: runtime.ensureNetworkProxyReady,
    contentSource: topic.source,
    contentWidth: runtime.contentWidth,
    mediaReferrer: topicLayoutDetail?.mediaReferrer,
    nodeSeekMediaUserAgent: runtime.nodeSeekMediaUserAgent,
    notify: runtime.notify,
    scope: focused && readableDetail ? readScope : null
  });
  const html = useHtmlRenderingController({
    mediaSessionIdentity,
    onOpenExternalUrl: openExternalUrl,
    onOpenImagePreview: imagePreviewController.openImagePreview,
    onOpenTopic: openTopicDestination,
    onOpenUser: stableOpenUser,
    nodeSeekMediaUserAgent: runtime.nodeSeekMediaUserAgent,
    selectedTopic,
    settings,
    theme,
    topicDetail: topicLayoutDetail,
    webViewBlockMessage: runtime.networkProxyWebViewBlockMessage
  });
  const [displayedPreview, setDisplayedPreview] = useState<ImagePreviewItem | null>(null);
  const visibility = topicEntryVisibility(topic, currentDetail).kind;
  const canShareTopic = visibility !== 'private';
  const shareScope =
    focused && canShareTopic ? JSON.stringify([topic.source, topic.id, readScope, mediaSessionIdentity]) : null;
  const [shareSelection, setShareSelection] = useState<TopicShareState | null>(null);
  const imageShareDetail =
    readableDetail && (readableDetail.contentHtml.trim() || standaloneTopicPolls(readableDetail))
      ? readableDetail
      : null;
  const canShareImage = Boolean(imageShareDetail);
  const sharingTopic =
    shareSelection?.scope === shareScope && (shareSelection.kind === 'options' || canShareImage)
      ? shareSelection
      : null;
  const canFavoriteLocally = visibility === 'public';
  const toggleTopicFavorite = useCallback(() => {
    if (!navigation.isFocused() || !canFavoriteLocally) return;
    runtime.reader.commit({
      type: 'favorite',
      topic: topicSummary(currentDetail || topic),
      enabled: !runtime.reader.dataRef.current.favorites[topicKey(topic)],
      at: new Date().toISOString()
    });
  }, [canFavoriteLocally, currentDetail, navigation, runtime.reader, topic]);
  const closeTopicShare = useCallback(() => setShareSelection(null), []);
  useEffect(() => {
    setShareSelection((current) =>
      current?.scope === shareScope && (current.kind === 'options' || canShareImage) ? current : null
    );
  }, [canShareImage, shareScope]);
  const previewOrigin = imagePreviewController.imagePreview ? displayedPreview?.readingOrigin : undefined;
  const previewInteractionRef = useRef<(() => void) | null>(null);
  const interactWithPreview = useCallback(() => previewInteractionRef.current?.(), []);
  const readingRuntime = topicController.readingRuntime;
  const readingScope = readingRuntime?.scope();
  useEffect(() => {
    if (!active || topic.source !== 'linuxdo' || previewOrigin?.topicId !== topic.id || !readingRuntime) return;
    const preview = readingRuntime.begin(topic.id);
    const anchor = readingRuntime.state()[topic.id]?.anchor;
    preview.visible(
      [previewOrigin.floor],
      anchor?.floor === previewOrigin.floor ? anchor : { floor: previewOrigin.floor }
    );
    preview.active(true);
    previewInteractionRef.current = preview.interact;
    return () => {
      previewInteractionRef.current = null;
      preview.end();
    };
  }, [active, previewOrigin?.floor, previewOrigin?.topicId, readingRuntime, readingScope, topic.id, topic.source]);
  const actions = useTopicActionsController({
    active,
    isRouteFocused: navigation.isFocused,
    sessionEpochs: runtime.account.sessionEpochs,
    linuxDoUserAgent: runtime.account.getLinuxDoUserAgent,
    openLogin: runtime.account.openLogin,
    showLinuxDoVerification: runtime.account.showLinuxDoVerification,
    ensureWritableSession: runtime.account.ensureWritableSession,
    fetcher: runtime.fetcher,
    isWritableSessionTicketCurrent: runtime.account.isWritableSessionTicketCurrent,
    getNodeSeekUserAgent: runtime.account.getNodeSeekUserAgent,
    ensureNodeImageApiKey: runtime.account.ensureNodeImageApiKey,
    notify: runtime.notify,
    onSessionExpired: runtime.account.onSessionExpired,
    requestAccountRecheck: runtime.account.requestAccountRecheck,
    readGateway: runtime.account.readGateway,
    replyView: topicController.replyView,
    refreshTopicReplies,
    siteSessionViewModels: runtime.account.sessionViewModels,
    refreshWholeTopic,
    topicDetail,
    topicReplies,
    topicSession
  });
  const closeReplyComposerRequest = useRef<(() => void) | null>(null);
  const closeReplyComposer = useCallback(() => {
    const request = closeReplyComposerRequest.current;
    if (request) request();
    else topicComposer.toggle(false);
  }, [topicComposer]);
  const copyLink = useCallback(
    async (current: Topic): Promise<TopicShareCopyResult> => {
      if (!navigation.isFocused()) return 'skipped';
      await copyTopicLink(current.url);
      return 'copied';
    },
    [navigation]
  );
  const { notify } = runtime;
  const shareTopic = useCallback(
    async (current: Topic, signal: AbortSignal) => {
      if (!navigation.isFocused()) return;
      await shareTopicWithClipboardFallback({
        copy: async () => {
          await copyLink(current);
        },
        notify: (message) => {
          if (navigation.isFocused()) notify(message);
        },
        share: () => shareTopicLink(current, signal)
      });
    },
    [copyLink, navigation, notify]
  );
  const openTopicShare = () => {
    if (shareScope) setShareSelection({ kind: 'options', topic: currentDetail || topic, scope: shareScope });
  };
  type RefreshPosition = Parameters<typeof topicController.refreshFromMenu>[1];
  const stableRefreshReplies = useLatestCallback((anchor?: RefreshPosition) =>
    topicController.refreshFromMenu('replies', anchor)
  );
  const stableMenuTopic = useLatestCallback((anchor?: RefreshPosition) =>
    topicController.refreshFromMenu('topic', anchor)
  );
  const stableRefreshWholeTopic = useLatestCallback(refreshWholeTopic);
  return (
    <TopicRouteBackBoundary
      imagePreviewOpen={Boolean(imagePreviewController.imagePreview)}
      replyComposerOpen={replyComposerIntent.kind !== 'closed' || replyEditRecovery !== null}
      closeImagePreview={imagePreviewController.closeImagePreview}
      closeReplyComposer={closeReplyComposer}
    >
      <NavigationBackdropProvider>
        <OriginalImageUpgradeBoundary enabled={active}>
          <TopicPacketPage
            ref={packetPage}
            focused={focused}
            scope={packetScope}
            username={packetUsername}
            viewer={packetViewer}
            getUserAgent={runtime.account.getLinuxDoUserAgent}
            beginAuthorization={runtime.account.beginLinuxDoPacketAuthorization}
            blockMessage={runtime.networkProxyWebViewBlockMessage}
          >
            {/* Background accessibility props must not change the native parent of media views. */}
            <View
              collapsable={false}
              accessibilityElementsHidden={!active}
              importantForAccessibility={active ? 'auto' : 'no-hide-descendants'}
              pointerEvents={active ? 'auto' : 'none'}
              style={fillSpace}
            >
              <TopicScreen
                active={active}
                composerRouteFocused={focused}
                closeReplyComposerRequest={closeReplyComposerRequest}
                actions={actions}
                article={{
                  busy: topicBusy,
                  error: topicError || null,
                  topic: topicLayoutDetail,
                  ...(topicDetail?.source === 'yaohuo' ? { yaohuoBookmarked: topicDetail.bookmarked } : {})
                }}
                chrome={{
                  accountCheck:
                    visibility === 'public' && currentDetail && !privateOwner && topic.source !== 'v2ex'
                      ? {
                          session: runtime.account.sessionViewModels[topic.source],
                          reconcile: runtime.account.reconcileAccountStatus
                        }
                      : undefined,
                  ...(managementScope && management && authorId
                    ? {
                        yaohuo: {
                          page: management,
                          authorId,
                          closed: currentDetail?.closed,
                          load: runtime.account.readGateway.getYaohuoTopicManagement,
                          onSelect: (action: YaohuoManagementAction) => {
                            if (navigation.isFocused()) setOpenManagement({ scope: managementScope, action });
                          }
                        }
                      }
                    : {}),
                  ...(edit
                    ? {
                        editTopic: () => {
                          if (navigation.isFocused()) navigation.push('TopicComposer', edit);
                        }
                      }
                    : {}),
                  back: () => goBackFromFocusedRoute(navigation),
                  favorite: topicFavorite,
                  getDiscourseEmojiUrls: runtime.account.readGateway.getEmojiUrls,
                  openOriginal: openOriginalUrl,
                  openReadingSettings: () => {
                    if (navigation.isFocused()) navigation.push('ReadingSettings');
                  },
                  openTopic: openTopicDestination,
                  openUser: stableOpenUser,
                  refreshReplies: stableRefreshReplies,
                  refreshTopic: stableMenuTopic,
                  share: canShareTopic ? openTopicShare : undefined,
                  toggleFavorite: canFavoriteLocally ? toggleTopicFavorite : undefined
                }}
                bodyMediaPaused={Boolean(imagePreviewController.imagePreview || sharingTopic)}
                html={{ ...html, contentWidth: runtime.contentWidth, mediaSessionIdentity }}
                nodeSeekUserId={runtime.account.nodeSeekUserId}
                onImagePreviewDescriptors={imagePreviewController.registerImagePreviewDescriptors}
                read={topicController}
                session={topicSession}
                topicScrollRef={topicScrollRef}
              />
              <ImagePreviewModal
                preview={imagePreviewController.imagePreview}
                nodeSeekMediaUserAgent={runtime.nodeSeekMediaUserAgent}
                onClose={imagePreviewController.closeImagePreview}
                onSave={imagePreviewController.savePreviewImage}
                onVisibleImageChange={setDisplayedPreview}
                onInteraction={interactWithPreview}
              />
              {sharingTopic?.kind === 'options' ? (
                <TopicShareOptions
                  topic={sharingTopic.topic}
                  onClose={closeTopicShare}
                  onShareLink={(signal) => shareTopic(sharingTopic.topic, signal)}
                  onCopyLink={() => copyLink(sharingTopic.topic)}
                  onShareImage={
                    imageShareDetail
                      ? () => setShareSelection({ kind: 'image', topic: imageShareDetail, scope: sharingTopic.scope })
                      : undefined
                  }
                />
              ) : null}
              {operation && authorId ? (
                <YaohuoTopicOperationSheet
                  key={managementScope}
                  target={operation}
                  title={currentDetail?.title}
                  onSubmit={yaohuoTopicOperationHandler(operation, authorId, runtime.account, runtime, (receipt) =>
                    removeDeletedYaohuoTopic(queryClient, receipt)
                  )}
                  onClose={(uncertain) => {
                    setOpenManagement(null);
                    if (uncertain && navigation.isFocused()) void stableRefreshWholeTopic();
                  }}
                  onComplete={(result) => {
                    setOpenManagement(null);
                    if (result === 'deleted') {
                      if (!navigation.isFocused()) return;
                      runtime.notify('帖子已删除');
                      goBackFromFocusedRoute(navigation);
                    } else if (result === 'ended' && navigation.isFocused()) {
                      runtime.notify('帖子已结束');
                      void stableRefreshWholeTopic();
                    }
                  }}
                />
              ) : null}
              {sharingTopic?.kind === 'image' ? (
                <TopicShareSheet
                  key={sharingTopic.scope}
                  topic={sharingTopic.topic}
                  mediaContext={html.mediaContext}
                  nodeSeekUserAgent={runtime.nodeSeekMediaUserAgent}
                  onClose={closeTopicShare}
                  onBack={openTopicShare}
                />
              ) : null}
            </View>
          </TopicPacketPage>
        </OriginalImageUpgradeBoundary>
      </NavigationBackdropProvider>
    </TopicRouteBackBoundary>
  );
}
