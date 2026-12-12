import { NodeSeekNotificationSearchIncomplete } from '@/domain/forum/replySearchContinuation';
import { useDiscoursePolicyOperation } from '@/ui/hooks/useDiscoursePolicyOperation';
import { createNotificationRecoveryOwner, retryNotificationRead } from './notificationRecoveryOwner';
import { createNotificationReadReceipt } from './notificationReadReceipt';
import { createNotificationConversationHistory } from './notificationConversationHistory';
import { topicLocationForReply } from '@/domain/forum/topicLocation';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Alert } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { useIsFocused } from '@react-navigation/native';
import { focusManager, useQuery, useQueryClient } from '@tanstack/react-query';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { dispatchTopicRoute } from '@/ui/navigation/appRouteActions';
import type { Topic, TopicLocationTarget, UserReference } from '@/domain/forum/models';
import type { ForumNotification, PrivateTopicTimings } from '@/domain/notifications/models';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { parseForumTopicLink } from '@/domain/forum/links';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { useScopedVisit, useVisitCallback } from '@/ui/hooks/useScopedVisit';
import { errorMessage } from '@/platform/network/errors';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { openHttpUrl } from '@/ui/navigation/openHttpUrl';
import { getQueryEntry } from '@/platform/query/queryEntry';
import { forumQueryKeys } from '@/platform/query/serverState';
import {
  captureDiscoursePolicyRead,
  readDiscoursePolicyWriteBlock,
  recordDiscoursePolicyReceipt,
  selectDiscoursePolicyWriteBlock,
  useDiscoursePolicyState
} from '@/platform/query/discoursePolicyCache';
import { resumeExactQuery } from '@/platform/query/useFirstPageInfiniteQuery';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { ContentSourceDisabledState } from '@/ui/controls/FeedbackStates';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { notificationErrorAction } from './notificationPresentation';
import { notificationActorUser } from './notificationActor';
import { NotificationContactTitle } from './NotificationContactTitle';
import { NotificationDetailScreen } from './NotificationDetailScreen';
import {
  refreshAfterNotificationWrite,
  useNotificationRouteRuntime,
  type NotificationRouteRuntimeValue
} from './NotificationRouteRuntime';
import { useNotificationConversationReply } from './useNotificationConversationReply';

type NotificationDetailRouteProps = NativeStackScreenProps<RootStackParamList, 'NotificationDetail'>;

const historyReadFailure = {
  earlier: '更早消息读取失败',
  later: '更新消息读取失败',
  reset: '重新读取会话失败'
};

function notificationReplyLocation({ source, target }: ForumNotification) {
  if (target.type !== 'topic-post') return;
  const postId = Number(target.postId);
  const commentId = Number.isSafeInteger(postId) && postId > 0 ? postId : undefined;
  if (!commentId && !target.postNumber) return;
  return topicLocationForReply(source, {
    ...(commentId ? { commentId } : {}),
    ...(target.postNumber ? { floor: target.postNumber } : {})
  });
}

export function NotificationDetailRoute({ navigation, route }: NotificationDetailRouteProps) {
  const runtime = useNotificationRouteRuntime();
  const source = route.params.notification.source;
  const enabled = runtime.enabledNotificationSources.includes(source);
  useLayoutEffect(() => {
    if (!enabled) navigation.setOptions?.({ title: '消息详情', headerTitle: undefined });
  }, [enabled, navigation]);
  if (!enabled) {
    return <ContentSourceDisabledState source={source} navigation={navigation} />;
  }
  return (
    <EnabledNotificationDetailRoute
      key={`${source}:${route.params.identityKey}:${route.params.notification.id}`}
      navigation={navigation}
      route={route}
      runtime={runtime}
    />
  );
}

function EnabledNotificationDetailRoute({
  navigation,
  route,
  runtime
}: NotificationDetailRouteProps & { runtime: NotificationRouteRuntimeValue }) {
  const queryClient = useQueryClient();
  const { notification: item, identityKey } = route.params;
  const target = item.target;
  const chatConversation = target.type === 'chat-channel';
  const canMarkRead = target.type !== 'chat-thread';
  const currentIdentityKey = runtime.identityKeys[item.source];
  const replySessionEpoch = runtime.sessionEpochs[item.source];
  const linuxDoPrivateTopic = item.source === 'linuxdo' && target.type === 'private-conversation';
  const privateTopicReceipt =
    linuxDoPrivateTopic && !item.remoteReadId && item.id === `private-topic:${target.conversationId}`;
  const canAccessSource = currentIdentityKey === identityKey && runtime.activeSources.includes(item.source);
  const accessError =
    currentIdentityKey && currentIdentityKey !== identityKey
      ? '账号状态已变化，请返回消息列表重新打开。'
      : '账号状态暂时无法确认，请返回消息列表后重试。';
  const gateway = runtime.gateway;
  const notify = runtime.notify;
  const openAccountSurface = runtime.openAccountSurface;
  const refreshSnapshots = runtime.refreshSnapshots;
  const [readReceipt] = useState(createNotificationReadReceipt);
  const [markPhase, setMarkPhase] = useState(readReceipt.phase);
  const publishMark = useCallback(() => setMarkPhase(readReceipt.phase), [readReceipt]);
  const routeFocused = useIsFocused();
  const appFocused = useSyncExternalStore(focusManager.subscribe, () => focusManager.isFocused());
  const nodeSeekConversation = item.source === 'nodeseek' && target.type === 'private-conversation';
  const [markMessage, setMarkMessage] = useState('');
  const detailScope = JSON.stringify([item.source, item.id, identityKey, replySessionEpoch, canAccessSource]);
  const detailVisit = useScopedVisit(routeFocused && appFocused ? detailScope : null);
  const navigationVisit = useScopedVisit(canAccessSource ? detailScope : null);
  const detailScopeRef = useCommittedRef({
    runtime,
    routeFocused,
    itemId: item.id,
    source: item.source,
    canAccessSource,
    sessionEpoch: replySessionEpoch
  });
  const showDetailVerification = useCallback(
    (error: unknown) => {
      if (item.source !== 'linuxdo' || !isLinuxDoCloudflareError(error)) return;
      const isCurrent = () =>
        detailVisit.isCurrent() && canAccessSource && navigation.isFocused() && focusManager.isFocused();
      if (isCurrent()) void openAccountSurface('linuxdo', errorMessage(error), { kind: 'website', isCurrent });
    },
    [canAccessSource, detailVisit, item.source, navigation, openAccountSurface]
  );

  const [policyError, setPolicyError] = useState('');

  const [historyFlow] = useState(createNotificationConversationHistory);
  const [historyView, setHistoryView] = useState(historyFlow.snapshot);
  const { history: messageHistory, busy: historyBusy, error: historyError } = historyView;
  const publishHistory = useCallback(() => setHistoryView(historyFlow.snapshot), [historyFlow]);
  useLayoutEffect(() => {
    historyFlow.observedCommit(messageHistory);
    publishHistory();
  }, [historyFlow, messageHistory, publishHistory]);
  const cancelHistory = useCallback(() => {
    historyFlow.cancel();
    publishHistory();
  }, [historyFlow, publishHistory]);
  useEffect(() => {
    historyFlow.resetScope();
    publishHistory();
    return cancelHistory;
  }, [cancelHistory, historyFlow, publishHistory, replySessionEpoch]);
  useEffect(() => {
    if (!routeFocused || !canAccessSource) cancelHistory();
  }, [canAccessSource, cancelHistory, routeFocused]);
  useEffect(
    () =>
      focusManager.subscribe((focused) => {
        if (!focused) cancelHistory();
      }),
    [cancelHistory]
  );
  const detailQueryKey = useMemo(
    () =>
      forumQueryKeys.notificationDetail({
        source: item.source,
        identityKey,
        notificationId: item.id,
        sessionEpoch: replySessionEpoch
      }),
    [identityKey, item.id, item.source, replySessionEpoch]
  );
  useEffect(() => {
    if (!routeFocused) return;
    return () => {
      // The observer switches its query after effects clean up. Keep any other open copy of this detail.
      queueMicrotask(() => {
        const query = getQueryEntry(queryClient, detailQueryKey);
        if (!(query?.state.error instanceof NodeSeekNotificationSearchIncomplete) || query.getObserversCount() > 0)
          return;
        if (query.state.data !== undefined) queryClient.setQueryData(detailQueryKey, query.state.data);
        else queryClient.removeQueries({ queryKey: detailQueryKey, exact: true });
      });
    };
  }, [detailQueryKey, queryClient, routeFocused]);
  const detailReadTraceRef = useRef<DiagnosticTrace | undefined>(undefined);
  const policyAccount = item.source === 'linuxdo' ? { identityKey, sessionEpoch: replySessionEpoch } : undefined;
  const policyState = useDiscoursePolicyState(policyAccount);
  const readDetailPage = async (signal: AbortSignal, search?: NodeSeekNotificationSearchIncomplete) => {
    const topicId = target.type === 'topic' || target.type === 'topic-post' ? target.topicId : undefined;
    const observe =
      policyAccount && topicId ? captureDiscoursePolicyRead(queryClient, policyAccount, topicId, true) : undefined;
    const detail = await runtime.gateway.loadDetail(
      item,
      identityKey,
      signal,
      detailReadTraceRef.current,
      search,
      replySessionEpoch
    );
    return !signal.aborted && observe ? observe(detail) : detail;
  };
  const detailRead = {
    queryKey: detailQueryKey,
    queryFn: ({ signal }: { signal: AbortSignal }) => readDetailPage(signal)
  };
  const detailQuery = useQuery({
    ...detailRead,
    subscribed: routeFocused,
    enabled: (query) =>
      canAccessSource && routeFocused && !(query.state.error instanceof NodeSeekNotificationSearchIncomplete),
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchInterval:
      nodeSeekConversation && routeFocused && canAccessSource && !runtime.getReadBlock(item.source) ? 60_000 : false,
    refetchIntervalInBackground: false
  });
  const { replyProps, removalGuard } = useNotificationConversationReply({
    navigation,
    route,
    runtime,
    canAccessSource,
    routeFocused,
    appFocused,
    linuxDoPrivateTopic,
    detailQuery,
    detailQueryKey,
    showDetailVerification
  });
  const [detailRecoveries] = useState(createNotificationRecoveryOwner);
  useEffect(
    () => () => {
      detailRecoveries.cancel();
    },
    [routeFocused, detailRecoveries, item.id, item.source, identityKey]
  );
  useEffect(
    () =>
      focusManager.subscribe((focused) => {
        if (focused) return;
        detailRecoveries.cancel();
      }),
    [detailRecoveries]
  );
  useEffect(() => {
    if (!currentIdentityKey || currentIdentityKey === identityKey) return;
    detailRecoveries.cancel();
  }, [currentIdentityKey, identityKey, detailRecoveries]);
  const needsLogin = !currentIdentityKey && !runtime.sessions[item.source].isLoggedIn;
  const detailReadError = detailQuery.error ? sourceErrorFromUnknown(item.source, detailQuery.error) : undefined;
  const pendingReplySearch =
    detailQuery.error instanceof NodeSeekNotificationSearchIncomplete ? detailQuery.error : undefined;
  const retryDetail = useVisitCallback(detailVisit, async () => {
    const trace = beginDiagnosticTrace('source', 'notification-detail-retry', {
      source: item.source,
      state: 'retry',
      generation: replySessionEpoch,
      hasReadError: Boolean(detailReadError)
    });
    if (!routeFocused || !focusManager.isFocused() || detailRecoveries.pending) {
      finishDiagnosticTrace(trace, 'blocked', {
        source: item.source,
        reason: detailRecoveries.pending ? 'busy' : 'not_ready'
      });
      return;
    }
    const intent = detailRecoveries.begin();
    if (!intent) return;
    const surfaceCurrent = () => {
      const latest = detailScopeRef.current;
      return (
        detailRecoveries.current(intent) &&
        latest.itemId === item.id &&
        latest.source === item.source &&
        latest.routeFocused &&
        focusManager.isFocused() &&
        latest.runtime.enabledNotificationSources.includes(item.source) &&
        (!latest.runtime.identityKeys[item.source] || latest.runtime.identityKeys[item.source] === identityKey)
      );
    };
    const current = () =>
      surfaceCurrent() && detailScopeRef.current.runtime.sessionEpochs[item.source] === replySessionEpoch;
    const exactCurrent = () => current() && detailScopeRef.current.runtime.identityKeys[item.source] === identityKey;
    const recovery: ReadRecovery = {
      queryKey: detailQueryKey,
      explicit: true,
      isCurrent: exactCurrent,
      cancel: () => detailRecoveries.cancel(intent),
      resume: async (signal) => {
        const resumeTrace = beginDiagnosticTrace('source', 'notification-detail-resume', {
          source: item.source,
          parentTraceId: trace.traceId,
          state: 'resuming',
          generation: replySessionEpoch
        });
        try {
          if (!exactCurrent() || signal?.aborted) {
            finishDiagnosticTrace(resumeTrace, 'stale', { source: item.source, reason: 'stale' });
            return 'stale';
          }
          if (!signal) runtime.clearReadBlock(item.source, replySessionEpoch);
          detailReadTraceRef.current ??= resumeTrace;
          const result = signal
            ? await resumeExactQuery(queryClient, detailRead, exactCurrent, signal)
            : await detailQuery
                .refetch({ cancelRefetch: false })
                .then((read) =>
                  read.error ? { kind: 'failed' as const, error: read.error } : { kind: 'success' as const }
                );
          if (result.kind === 'stale' || signal?.aborted || !exactCurrent()) {
            const canceled = signal?.aborted || intent.controller.signal.aborted;
            finishDiagnosticTrace(resumeTrace, canceled ? 'canceled' : 'stale', {
              source: item.source,
              reason: canceled ? 'canceled' : 'stale'
            });
            return 'stale';
          }
          if (signal) detailScopeRef.current.runtime.clearReadBlock(item.source, replySessionEpoch);
          if (result.kind === 'failed') {
            const info = sourceErrorFromUnknown(item.source, result.error);
            runtime.reportReadError(item.source, info, replySessionEpoch);
            finishDiagnosticTrace(resumeTrace, info.kind === 'verification-required' ? 'blocked' : 'failure', {
              source: item.source,
              kind: info.kind,
              reason: normalizeDiagnosticReason(result.error)
            });
            return info.kind === 'verification-required' ? 'verification-required' : 'failed';
          }
          finishDiagnosticTrace(resumeTrace, 'success', { source: item.source, state: 'loaded' });
          return 'completed';
        } catch (error) {
          const reason = normalizeDiagnosticReason(error);
          finishDiagnosticTrace(resumeTrace, reason === 'canceled' ? 'canceled' : 'failure', {
            source: item.source,
            reason
          });
          throw error;
        } finally {
          if (detailReadTraceRef.current === resumeTrace) detailReadTraceRef.current = undefined;
        }
      }
    };
    try {
      if (needsLogin) {
        markDiagnosticStage(trace, 'guard', { source: item.source, state: 'open', reason: 'login_required' });
        await runtime.openAccountSurface(item.source, '登录已失效，请重新登录。');
        finishDiagnosticTrace(trace, 'blocked', { source: item.source, state: 'open', reason: 'login_required' });
        return;
      }
      if (!canAccessSource) return;
      if (pendingReplySearch && exactCurrent()) {
        const result = await resumeExactQuery(
          queryClient,
          { ...detailRead, queryFn: ({ signal }) => readDetailPage(signal, pendingReplySearch) },
          exactCurrent,
          intent.controller.signal
        );
        finishDiagnosticTrace(
          trace,
          result.kind === 'success' ? 'success' : result.kind === 'stale' ? 'stale' : 'failure',
          { source: item.source }
        );
        return;
      }
      await retryNotificationRead({
        source: item.source,
        runtime,
        error: detailReadError,
        current,
        surfaceCurrent,
        recovery,
        trace,
        read: async () => {
          const outcome = await recovery.resume();
          finishDiagnosticTrace(
            trace,
            outcome === 'completed' ? 'success' : outcome === 'stale' ? 'stale' : 'failure',
            {
              source: item.source,
              ...(outcome === 'completed' ? {} : { reason: outcome === 'stale' ? 'stale' : 'refresh_failed' })
            }
          );
        }
      });
    } catch (error) {
      const reason = normalizeDiagnosticReason(error);
      finishDiagnosticTrace(trace, intent.controller.signal.aborted || reason === 'canceled' ? 'canceled' : 'failure', {
        source: item.source,
        reason: intent.controller.signal.aborted ? 'canceled' : reason
      });
      if (current()) runtime.notify(errorMessage(error));
    } finally {
      finishDiagnosticTrace(trace, intent.controller.signal.aborted ? 'canceled' : current() ? 'blocked' : 'stale', {
        source: item.source,
        reason: intent.controller.signal.aborted ? 'canceled' : current() ? 'not_ready' : 'stale'
      });
      detailRecoveries.settled(intent);
    }
  });
  const policy = detailQuery.data?.policy;
  const policyScope = JSON.stringify([identityKey, item.id, policy?.postId, policy?.version, replySessionEpoch]);
  const { policies, policyBusy } = useDiscoursePolicyOperation(policyScope);
  const policyRecord = policy ? policyState[policy.postId] : undefined;
  const policyMarker = policyRecord?.phase === 'awaiting-readback' ? policyRecord.receipt : undefined;
  const policyBlocked = policy ? selectDiscoursePolicyWriteBlock(policyState, policy) : undefined;
  const loadMessageHistory = useVisitCallback(
    detailVisit,
    async (direction: 'earlier' | 'later' | 'reset', tailRefresh?: ReturnType<typeof historyFlow.latest>) => {
      if (!canAccessSource || !routeFocused || !focusManager.isFocused()) return;
      const history = historyFlow.committed;
      if (direction !== 'reset' && (!history || history.sessionEpoch !== replySessionEpoch)) return;
      const request =
        direction === 'reset'
          ? historyFlow.beginReset()
          : (tailRefresh ?? historyFlow.beginPage(direction, replySessionEpoch));
      if (!request) return;
      const { controller } = request;
      const current = () => {
        const scope = detailScopeRef.current;
        return (
          historyFlow.owns(controller) &&
          scope.canAccessSource &&
          scope.routeFocused &&
          scope.sessionEpoch === replySessionEpoch &&
          focusManager.isFocused()
        );
      };
      publishHistory();
      try {
        if (request.kind === 'reset') {
          const result = await detailQuery.refetch();
          if (!current()) return;
          if (result.error) throw result.error;
          if (!result.data?.messages || !result.data.messageHistory) return;
          const { messages, messageHistory } = result.data;
          historyFlow.receivedReset(
            controller,
            replySessionEpoch,
            messages,
            messageHistory.olderCursor,
            messageHistory.newerCursor
          );
        } else {
          const notification = item.source === 'yaohuo' ? (detailQuery.data?.notification ?? item) : item;
          if (request.kind === 'earlier') {
            const page = await gateway.loadEarlierMessages(
              notification,
              request.cursor,
              identityKey,
              controller.signal,
              replySessionEpoch
            );
            if (!current()) return;
            historyFlow.receivedEarlier(controller, page);
          } else {
            const page = await gateway.loadLaterMessages(
              notification,
              request.cursor,
              identityKey,
              controller.signal,
              replySessionEpoch
            );
            if (!current()) return;
            historyFlow.receivedLater(controller, page);
          }
        }
        publishHistory();
      } catch (error) {
        if (current()) {
          historyFlow.failed(controller, `${historyReadFailure[request.kind]}：${errorMessage(error)}`);
          publishHistory();
          showDetailVerification(error);
        }
      } finally {
        historyFlow.finished(controller);
        publishHistory();
      }
    }
  );
  useEffect(() => {
    const messages = detailQuery.data?.messages;
    const pagination = detailQuery.data?.messageHistory;
    if (
      !canAccessSource ||
      !messages ||
      !pagination ||
      !detailQuery.isSuccess ||
      detailQuery.isFetching ||
      !routeFocused ||
      !focusManager.isFocused()
    )
      return;
    const tailRefresh = historyFlow.latest(replySessionEpoch, messages, pagination.olderCursor, pagination.newerCursor);
    publishHistory();
    if (tailRefresh) void loadMessageHistory('later', tailRefresh);
  }, [
    canAccessSource,
    detailQuery.data,
    detailQuery.dataUpdatedAt,
    detailQuery.isFetching,
    detailQuery.isSuccess,
    historyFlow,
    loadMessageHistory,
    publishHistory,
    replySessionEpoch,
    routeFocused
  ]);
  const displayDetail = useMemo(() => {
    const detail = detailQuery.data;
    return detail?.messageHistory && messageHistory?.sessionEpoch === replySessionEpoch
      ? {
          ...detail,
          messages: messageHistory.messages,
          messageHistory: {
            olderCursor: messageHistory.earlier.cursor,
            ...(messageHistory.later ? { newerCursor: messageHistory.later.cursor } : {})
          }
        }
      : detail;
  }, [detailQuery.data, messageHistory, replySessionEpoch]);
  const actorUser = useMemo(
    () =>
      canAccessSource && detailQuery.data
        ? notificationActorUser(detailQuery.data.notification) || undefined
        : undefined,
    [canAccessSource, detailQuery.data]
  );
  const privateConversation = item.kind === 'private-message' && Boolean(detailQuery.data?.messages);
  const actorInHeader = Boolean(privateConversation && actorUser && item.source !== 'linuxdo');
  const openActor = useVisitCallback(navigationVisit, (user: UserReference) => {
    if (navigation.isFocused() && focusManager.isFocused()) navigation.navigate('User', { user });
  });
  useEffect(() => {
    setPolicyError('');
    return policies.cancel;
  }, [identityKey, item.id, policy?.postId, policy?.version, replySessionEpoch, policies]);
  useEffect(() => {
    if (routeFocused && canAccessSource) return;
    policies.cancel();
  }, [canAccessSource, routeFocused, policies]);
  useEffect(
    () =>
      focusManager.subscribe((focused) => {
        if (!focused) policies.cancel();
      }),
    [policies]
  );
  useEffect(() => {
    navigation.setOptions?.({
      title:
        canAccessSource && (privateConversation || chatConversation)
          ? (detailQuery.data?.title ?? (chatConversation ? item.title : '消息详情'))
          : '消息详情',
      headerTitle:
        actorInHeader && actorUser
          ? () => <NotificationContactTitle user={actorUser} onPress={() => openActor(actorUser)} />
          : undefined
    });
  }, [
    actorInHeader,
    actorUser,
    canAccessSource,
    chatConversation,
    item.title,
    privateConversation,
    detailQuery.data?.title,
    navigation,
    openActor
  ]);
  useLayoutEffect(() => {
    readReceipt.beginVisit();
    publishMark();
    const cancelMark = () => readReceipt.cancel();
    const unsubscribe = focusManager.subscribe((focused) => {
      if (!focused) {
        cancelMark();
        publishMark();
      }
    });
    return () => {
      unsubscribe();
      cancelMark();
    };
  }, [appFocused, canAccessSource, publishMark, readReceipt, replySessionEpoch, routeFocused]);
  const markRead = useVisitCallback(
    detailVisit,
    async (refreshDetail: boolean, observed?: PrivateTopicTimings): Promise<void> => {
      if (
        !canMarkRead ||
        navigation.isFocused?.() === false ||
        !routeFocused ||
        !focusManager.isFocused() ||
        !canAccessSource ||
        readReceipt.phase === 'pending' ||
        (!nodeSeekConversation && !privateTopicReceipt && (!item.unread || readReceipt.phase === 'confirmed')) ||
        (privateTopicReceipt && !item.unread && detailQuery.data?.privateLastReadPostNumber === undefined)
      )
        return;
      const privateTimings = privateTopicReceipt
        ? (observed ?? readReceipt.privateTopicTimings(detailQuery.data?.privateLastReadPostNumber))
        : undefined;
      if (privateTopicReceipt && !privateTimings) {
        if (refreshDetail) setMarkMessage('请先阅读需要标记的私信');
        return;
      }
      const attempt = readReceipt.begin(privateTimings);
      if (!attempt) return;
      const controller = attempt.controller;
      publishMark();
      const current = () => detailVisit.isCurrent() && readReceipt.owns(attempt) && focusManager.isFocused();
      let attemptedWrite = false;
      try {
        const refreshed = refreshDetail ? await detailQuery.refetch() : undefined;
        if (!current()) return;
        if (refreshed?.error) throw refreshed.error;
        const detail = refreshed ? refreshed.data : detailQuery.data;
        if (!detail) throw new Error('消息详情暂不可用');
        const unreadMessageIds = readReceipt.select(attempt, detail.unreadMessageIds, refreshDetail);
        if (nodeSeekConversation && !unreadMessageIds.length) {
          const phase = readReceipt.noMessages(attempt, detail.unreadMessageIds);
          publishMark();
          if (phase === 'confirmed') setMarkMessage('');
          return;
        }
        readReceipt.willSend(attempt);
        attemptedWrite = true;
        const result = await gateway.markRead(
          item,
          nodeSeekConversation ? { ...detail, unreadMessageIds } : detail,
          identityKey,
          controller.signal,
          privateTimings,
          replySessionEpoch
        );
        if (current()) {
          const remainingUnread = readReceipt.completed(
            attempt,
            result.confirmed,
            nodeSeekConversation ? detail.unreadMessageIds : undefined,
            result.remainingUnread
          );
          publishMark();
          setMarkMessage(
            result.confirmed
              ? remainingUnread && !privateTopicReceipt
                ? '部分消息的已读状态未确认'
                : ''
              : result.message || '原站未确认已读状态'
          );
        }
      } catch (error) {
        if (current()) {
          readReceipt.failed(attempt);
          publishMark();
          setMarkMessage(`已读状态未更新：${errorMessage(error)}`);
          if (refreshDetail) showDetailVerification(error);
        }
      } finally {
        // A canceled response cannot undo a server write. Reconciliation failure
        // must not turn a confirmed write back into a retryable attempt.
        if (attemptedWrite) {
          await refreshAfterNotificationWrite(queryClient, refreshSnapshots, {
            source: item.source,
            identityKey,
            sessionEpoch: replySessionEpoch
          });
        }
      }
    }
  );
  const lastPrivateRead = detailQuery.data?.privateLastReadPostNumber;
  const canObservePrivateRead = Boolean(
    privateTopicReceipt &&
    appFocused &&
    routeFocused &&
    canAccessSource &&
    !detailQuery.isError &&
    detailQuery.data &&
    (item.unread || lastPrivateRead !== undefined)
  );
  const observePrivatePosts = useVisitCallback(detailVisit, (floors?: readonly number[]) => {
    if (!canObservePrivateRead || !focusManager.isFocused()) {
      readReceipt.stopPrivateReading();
      return;
    }
    if (floors) readReceipt.observePrivatePosts(floors, performance.now());
    readReceipt.schedulePrivateRead(lastPrivateRead, (reading) => void markRead(false, reading));
  });
  useEffect(observePrivatePosts, [canObservePrivateRead, lastPrivateRead, observePrivatePosts]);
  useEffect(() => {
    if (
      !privateTopicReceipt &&
      routeFocused &&
      canAccessSource &&
      canMarkRead &&
      detailQuery.data &&
      (!chatConversation || item.remoteReadId || Boolean(detailQuery.data.messages?.length)) &&
      !detailQuery.isFetching &&
      !detailQuery.isError &&
      (!readReceipt.attemptedThisVisit ||
        (nodeSeekConversation && readReceipt.hasNewMessages(detailQuery.data.unreadMessageIds)))
    ) {
      void markRead(false);
    }
  }, [
    canAccessSource,
    canMarkRead,
    chatConversation,
    detailQuery.data,
    detailQuery.dataUpdatedAt,
    detailQuery.isError,
    detailQuery.isFetching,
    item.remoteReadId,
    markPhase,
    markRead,
    nodeSeekConversation,
    privateTopicReceipt,
    routeFocused,
    readReceipt
  ]);
  const detailTopic = !detailQuery.isError && detailQuery.data?.topic;
  const convertedTopic =
    canAccessSource &&
    linuxDoPrivateTopic &&
    detailQuery.error &&
    'reason' in detailQuery.error &&
    detailQuery.error.reason === 'private-topic-now-public' &&
    'topicId' in detailQuery.error &&
    detailQuery.error.topicId === target.conversationId
      ? parseForumTopicLink(`https://linux.do/t/${target.conversationId}`)
      : null;
  const targetUrl = target.type === 'topic' || target.type === 'topic-post' ? target.url : undefined;
  const targetTopic = useMemo(() => {
    const resolved = detailTopic || convertedTopic;
    if (resolved || !targetUrl) return resolved;
    const fallback = parseForumTopicLink(targetUrl);
    return fallback ? { ...fallback, title: item.title } : null;
  }, [detailTopic, convertedTopic, targetUrl, item.title]);
  const openExternalUrl = useCallback(
    (url: string) => {
      if (navigation.isFocused()) return openHttpUrl(url, notify, WebBrowser.openBrowserAsync);
    },
    [navigation, notify]
  );
  const policyVisit = useScopedVisit(detailVisit.scope && canAccessSource && policy ? policyScope : null);
  const setPolicyAcceptance = useVisitCallback(policyVisit, (accepted: boolean) => {
    if (
      !policy ||
      !policyAccount ||
      navigation.isFocused?.() === false ||
      !routeFocused ||
      !focusManager.isFocused() ||
      !canAccessSource ||
      detailQuery.isError ||
      readDiscoursePolicyWriteBlock(queryClient, policyAccount, policy) ||
      (accepted ? !policy.canAccept : !policy.canRevoke)
    )
      return;
    const run = policies.claim({ scope: policyScope, busyDuringConfirmation: false });
    if (!run) return;
    const controller = run.controller;
    const current = () =>
      policyVisit.isCurrent() && navigation.isFocused?.() !== false && focusManager.isFocused() && policies.owns(run);
    const submit = async () => {
      if (!current() || readDiscoursePolicyWriteBlock(queryClient, policyAccount, policy)) {
        policies.cancelConfirmation(run);
        return;
      }
      if (!policies.beginSend(run)) return;
      setPolicyError('');
      try {
        const result = await gateway.setPolicyAcceptance(
          item,
          policy,
          accepted,
          identityKey,
          controller.signal,
          () => {
            if (!current() || readDiscoursePolicyWriteBlock(queryClient, policyAccount, policy)) {
              throw new Error('公告状态已变化，请刷新后重试');
            }
          },
          replySessionEpoch
        );
        if (!current()) return;
        if (result.confirmed) {
          recordDiscoursePolicyReceipt(queryClient, policyAccount, {
            postId: policy.postId,
            version: policy.version,
            accepted
          });
        } else setPolicyError(result.message || '原站未确认操作结果，请先重试读取消息核对状态。');
        const refreshed = await detailQuery.refetch();
        if (!current()) return;
        if (
          !refreshed.isError &&
          refreshed.data?.policy?.postId === policy.postId &&
          refreshed.data.policy.version === policy.version &&
          refreshed.data.policy.accepted === accepted
        ) {
          setPolicyError('');
        }
      } catch (error) {
        if (current()) {
          setPolicyError(errorMessage(error));
          showDetailVerification(error);
        }
      } finally {
        policies.finish(run);
      }
    };
    if (accepted) void submit();
    else {
      const cancelConfirmation = () => policies.cancelConfirmation(run);
      Alert.alert(
        '撤销阅读确认',
        '撤销后，原站可能再次提醒你阅读这条公告。',
        [
          {
            text: '取消',
            style: 'cancel',
            onPress: cancelConfirmation
          },
          {
            text: '撤销确认',
            style: 'destructive',
            onPress: () => void submit()
          }
        ],
        { cancelable: true, onDismiss: cancelConfirmation }
      );
    }
  });
  const openTopic = useVisitCallback(navigationVisit, (linkedTopic?: Topic, linkedLocation?: TopicLocationTarget) => {
    if (!navigation.isFocused() || !focusManager.isFocused()) return;
    const topic = linkedTopic || targetTopic;
    if (!topic) return;
    const location = linkedTopic ? linkedLocation : notificationReplyLocation(item);
    dispatchTopicRoute(() =>
      navigation.navigate('Topic', {
        topic:
          !linkedTopic && topic.source === 'linuxdo' && topic.isPrivateMessage
            ? { ...topic, privateMessageScope: { identityKey, sessionEpoch: replySessionEpoch } }
            : topic,
        location
      })
    );
  });
  return (
    <>
      <NotificationDetailScreen
        {...replyProps}
        canOpenTopic={Boolean(targetTopic)}
        openTopicLabel={convertedTopic ? '查看公开主题' : undefined}
        canRetry={canAccessSource || needsLogin}
        retryLabel={needsLogin ? '去登录' : pendingReplySearch ? '继续查找' : notificationErrorAction(detailReadError)}
        contentWidth={runtime.contentWidth}
        detail={canAccessSource && !convertedTopic ? displayDetail : undefined}
        error={canAccessSource ? (detailQuery.error ? errorMessage(detailQuery.error) : undefined) : accessError}
        loading={canAccessSource && detailQuery.isPending}
        markMessage={markMessage}
        markBusy={markPhase === 'pending'}
        onRetryMark={
          canAccessSource && canMarkRead && routeFocused && markPhase !== 'confirmed'
            ? () => {
                void markRead(true);
              }
            : undefined
        }
        onPrivateVisiblePosts={privateTopicReceipt ? observePrivatePosts : undefined}
        privateReadActive={canObservePrivateRead}
        nodeSeekMemberId={
          item.source === 'nodeseek' && runtime.sessions.nodeseek.currentUser?.id
            ? String(runtime.sessions.nodeseek.currentUser.id)
            : undefined
        }
        historyBusy={historyBusy}
        historyError={historyError}
        onLoadEarlierMessages={
          messageHistory?.earlier.blocked
            ? undefined
            : () => {
                void loadMessageHistory('earlier');
              }
        }
        onLoadLaterMessages={
          messageHistory?.later?.blocked
            ? undefined
            : () => {
                void loadMessageHistory('later');
              }
        }
        onResetMessageHistory={() => {
          void loadMessageHistory('reset');
        }}
        policyBusy={policyBusy}
        policyDisabled={!canAccessSource || !routeFocused || detailQuery.isError || Boolean(policyBlocked)}
        policyError={
          policyMarker && detailQuery.isError ? '暂时无法读取原站最新状态，请重试读取消息后核对。' : policyError
        }
        policyStatus={
          policyMarker
            ? policyMarker.accepted
              ? '阅读确认已提交，正在核对原站状态。'
              : '撤销确认已提交，正在核对原站状态。'
            : policyBlocked && '请刷新公告核对阅读状态。'
        }
        onSetPolicyAcceptance={setPolicyAcceptance}
        onOpenActor={openActor}
        actorUser={actorUser}
        actorInHeader={actorInHeader}
        routeActive={routeFocused}
        topicReplyAction={item.kind === 'mention' || item.kind === 'reply'}
        onOpenExternalUrl={openExternalUrl}
        onRetry={() => void retryDetail()}
        onOpenTopic={openTopic}
      />
      {removalGuard}
    </>
  );
}
