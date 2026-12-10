import { NodeSeekNotificationSearchIncomplete } from '@/domain/forum/replySearchContinuation';
import { useDiscoursePolicyOperation } from '@/ui/hooks/useDiscoursePolicyOperation';
import { createNotificationRecoveryOwner } from './notificationRecoveryOwner';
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
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { parseForumTopicLink } from '@/domain/forum/links';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { errorMessage } from '@/platform/network/errors';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { openHttpUrl } from '@/ui/navigation/openHttpUrl';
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
import { useNotificationRouteRuntime, type NotificationRouteRuntimeValue } from './NotificationRouteRuntime';
import { useNotificationConversationReply } from './useNotificationConversationReply';

type NotificationDetailRouteProps = NativeStackScreenProps<RootStackParamList, 'NotificationDetail'>;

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
  const item = route.params.notification;
  const chatConversation = item.target.type === 'chat-channel';
  const canMarkRead = item.target.type !== 'chat-thread';
  const identityKey = route.params.identityKey;
  const currentIdentityKey = runtime.identityKeys[item.source];
  const replySessionEpoch = runtime.sessionEpochs[item.source];
  const linuxDoPrivateTopic = item.source === 'linuxdo' && item.target.type === 'private-conversation';
  const privateTopicReceipt =
    linuxDoPrivateTopic &&
    !item.remoteReadId &&
    item.target.type === 'private-conversation' &&
    item.id === `private-topic:${item.target.conversationId}`;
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
  const nodeSeekConversation = item.source === 'nodeseek' && item.target.type === 'private-conversation';
  const [markMessage, setMarkMessage] = useState('');
  const detailRecoveryScopeRef = useCommittedRef({ runtime, routeFocused, itemId: item.id, source: item.source });
  const showDetailVerification = useCallback(
    (error: unknown) => {
      if (item.source !== 'linuxdo' || !isLinuxDoCloudflareError(error)) return;
      const isCurrent = () => {
        const scope = detailRecoveryScopeRef.current;
        return (
          navigation.isFocused() &&
          focusManager.isFocused() &&
          scope.runtime.activeSources.includes(item.source) &&
          scope.runtime.identityKeys[item.source] === identityKey &&
          scope.itemId === item.id &&
          scope.runtime.sessionEpochs[item.source] === replySessionEpoch
        );
      };
      if (isCurrent()) void openAccountSurface('linuxdo', errorMessage(error), { kind: 'website', isCurrent });
    },
    [identityKey, item.id, item.source, navigation, openAccountSurface, detailRecoveryScopeRef, replySessionEpoch]
  );

  const [policyError, setPolicyError] = useState('');

  const [historyFlow] = useState(createNotificationConversationHistory);
  const [historyView, setHistoryView] = useState(historyFlow.snapshot);
  const { history: messageHistory, busy: historyBusy, error: historyError } = historyView;
  const publishHistory = useCallback(() => setHistoryView(historyFlow.snapshot), [historyFlow]);
  const historyScopeRef = useCommittedRef({ canAccessSource, routeFocused, sessionEpoch: replySessionEpoch });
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
        const query = queryClient.getQueryCache().find({ queryKey: detailQueryKey, exact: true });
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
    const topicId = item.target.type === 'topic' || item.target.type === 'topic-post' ? item.target.topicId : undefined;
    const observe =
      policyAccount && topicId ? captureDiscoursePolicyRead(queryClient, policyAccount, topicId, true) : undefined;
    const detail = await (linuxDoPrivateTopic
      ? runtime.gateway.loadDetail(item, identityKey, signal, detailReadTraceRef.current, undefined, replySessionEpoch)
      : search
        ? runtime.gateway.loadDetail(item, identityKey, signal, detailReadTraceRef.current, search)
        : detailReadTraceRef.current
          ? runtime.gateway.loadDetail(item, identityKey, signal, detailReadTraceRef.current)
          : runtime.gateway.loadDetail(item, identityKey, signal));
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
  const retryDetail = useLatestCallback(async () => {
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
      const latest = detailRecoveryScopeRef.current;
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
      surfaceCurrent() && detailRecoveryScopeRef.current.runtime.sessionEpochs[item.source] === replySessionEpoch;
    const exactCurrent = () =>
      current() && detailRecoveryScopeRef.current.runtime.identityKeys[item.source] === identityKey;
    const recovery: ReadRecovery = {
      queryKey: detailQueryKey,
      explicit: true,
      isCurrent: exactCurrent,
      cancel: () => {
        if (detailRecoveries.current(intent)) detailRecoveries.cancel();
      },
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
          if (signal) detailRecoveryScopeRef.current.runtime.clearReadBlock(item.source, replySessionEpoch);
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
      let info = detailReadError;
      if (notificationErrorAction(info) === '重试') {
        markDiagnosticStage(trace, 'credential', { source: item.source, state: 'session-check' });
        const result = await runtime.reconcileAccountStatus(item.source);
        markDiagnosticStage(trace, 'credential', {
          source: item.source,
          isAccountConfirmed: result.status === 'same',
          isAnonymous: result.status === 'anonymous'
        });
        if (result.status === 'anonymous' && surfaceCurrent()) {
          await runtime.openAccountSurface(item.source, '登录已失效，请重新登录。');
          finishDiagnosticTrace(trace, 'blocked', { source: item.source, state: 'open', reason: 'login_required' });
          return;
        }
        if (!current()) return;
        if (result.status === 'unknown') {
          if (result.errorInfo.kind !== 'verification-required') {
            runtime.notify(`账号状态暂不可确认：${result.error}`);
            finishDiagnosticTrace(trace, 'blocked', { source: item.source, reason: 'identity_unavailable' });
            return;
          }
          info = result.errorInfo;
        } else if (result.status !== 'same') return;
      }
      if (!current()) return;
      if (info && notificationErrorAction(info) !== '重试') {
        const reason = info.kind === 'verification-required' ? 'verification_required' : 'login_required';
        markDiagnosticStage(trace, 'guard', { source: item.source, state: 'open', reason });
        await runtime.openAccountSurface(
          item.source,
          info.message,
          info.kind === 'verification-required' ? recovery : undefined
        );
        finishDiagnosticTrace(trace, 'blocked', { source: item.source, state: 'open', reason });
      } else {
        const outcome = await recovery.resume();
        finishDiagnosticTrace(trace, outcome === 'completed' ? 'success' : outcome === 'stale' ? 'stale' : 'failure', {
          source: item.source,
          ...(outcome === 'completed' ? {} : { reason: outcome === 'stale' ? 'stale' : 'refresh_failed' })
        });
      }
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
  const historyRequestCurrent = useCallback(
    (controller: AbortController, sessionEpoch: number) =>
      historyFlow.owns(controller) &&
      !controller.signal.aborted &&
      historyScopeRef.current.canAccessSource &&
      historyScopeRef.current.routeFocused &&
      historyScopeRef.current.sessionEpoch === sessionEpoch &&
      focusManager.isFocused(),
    [historyScopeRef, historyFlow]
  );
  const loadMessageHistory = useLatestCallback(
    async (direction: 'earlier' | 'later', tailRefresh?: NonNullable<ReturnType<typeof historyFlow.beginLater>>) => {
      const history = historyFlow.committed;
      if (
        !history ||
        history.sessionEpoch !== replySessionEpoch ||
        !canAccessSource ||
        !routeFocused ||
        !focusManager.isFocused()
      )
        return;
      const request =
        tailRefresh ??
        (direction === 'earlier'
          ? historyFlow.beginEarlier(history.sessionEpoch)
          : historyFlow.beginLater(history.sessionEpoch));
      if (!request) return;
      const controller = request.controller;
      publishHistory();
      try {
        const notification = item.source === 'yaohuo' ? (detailQuery.data?.notification ?? item) : item;
        if (direction === 'earlier') {
          const page = await gateway.loadEarlierMessages(
            notification,
            request.cursor,
            identityKey,
            controller.signal,
            ...((linuxDoPrivateTopic ? [history.sessionEpoch] : []) as [number?])
          );
          if (!historyRequestCurrent(controller, history.sessionEpoch)) return;
          historyFlow.receivedEarlier(controller, page);
        } else {
          const page = await gateway.loadLaterMessages(notification, request.cursor, identityKey, controller.signal);
          if (!historyRequestCurrent(controller, history.sessionEpoch)) return;
          historyFlow.receivedLater(controller, page);
        }
        publishHistory();
      } catch (error) {
        if (historyRequestCurrent(controller, history.sessionEpoch)) {
          historyFlow.failed(
            controller,
            `${direction === 'earlier' ? '更早' : '更新'}消息读取失败：${errorMessage(error)}`
          );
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
  const resetMessageHistory = useLatestCallback(async () => {
    if (!canAccessSource || !routeFocused || !focusManager.isFocused()) return;
    const request = historyFlow.beginReset();
    if (!request) return;
    const controller = request.controller;
    publishHistory();
    try {
      const result = await detailQuery.refetch();
      if (!historyRequestCurrent(controller, replySessionEpoch)) return;
      if (result.error) throw result.error;
      if (result.data?.messages && result.data.messageHistory) {
        historyFlow.receivedReset(
          controller,
          replySessionEpoch,
          result.data.messages,
          result.data.messageHistory.olderCursor,
          result.data.messageHistory.newerCursor
        );
        publishHistory();
      }
    } catch (error) {
      if (historyRequestCurrent(controller, replySessionEpoch)) {
        historyFlow.failed(controller, '重新读取会话失败：' + errorMessage(error));
        publishHistory();
        showDetailVerification(error);
      }
    } finally {
      historyFlow.finished(controller);
      publishHistory();
    }
  });
  const displayDetail = useMemo(() => {
    const detail = detailQuery.data;
    return detail?.messageHistory && messageHistory?.sessionEpoch === replySessionEpoch
      ? {
          ...detail,
          messages: messageHistory.messages,
          messageHistory: {
            olderCursor: messageHistory.olderCursor,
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
  const openActor = useLatestCallback((user: UserReference) => {
    if (navigation.isFocused()) navigation.navigate('User', { user });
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
  const markRead = useLatestCallback(async (refreshDetail: boolean): Promise<void> => {
    if (
      !canMarkRead ||
      !routeFocused ||
      !focusManager.isFocused() ||
      !canAccessSource ||
      readReceipt.phase === 'pending' ||
      (!nodeSeekConversation && !privateTopicReceipt && (!item.unread || readReceipt.phase === 'confirmed')) ||
      (privateTopicReceipt && !item.unread && detailQuery.data?.privateLastReadPostNumber === undefined)
    )
      return;
    const privateTimings = privateTopicReceipt
      ? readReceipt.privateTopicTimings(detailQuery.data?.privateLastReadPostNumber)
      : undefined;
    if (privateTopicReceipt && !privateTimings) {
      if (refreshDetail) setMarkMessage('请先阅读需要标记的私信');
      return;
    }
    const attempt = readReceipt.begin(privateTimings);
    if (!attempt) return;
    const controller = attempt.controller;
    publishMark();
    const current = () => readReceipt.owns(attempt) && focusManager.isFocused();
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
        ...((privateTopicReceipt ? [replySessionEpoch] : []) as [number?])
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
        await Promise.allSettled([
          queryClient.invalidateQueries({ queryKey: [...forumQueryKeys.notifications(item.source), 'list'] }),
          queryClient.invalidateQueries({ queryKey: [...forumQueryKeys.notifications('all'), 'list'] }),
          refreshSnapshots({ source: item.source, identityKey, sessionEpoch: replySessionEpoch })
        ]);
      }
    }
  });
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
  const recheckPrivateRead = useLatestCallback((): void => {
    if (canObservePrivateRead && focusManager.isFocused()) {
      readReceipt.schedulePrivateRead(lastPrivateRead, () => void markRead(false));
    } else {
      readReceipt.stopPrivateReading();
    }
  });
  const observePrivatePosts = useLatestCallback((floors: readonly number[]) => {
    if (!canObservePrivateRead || !focusManager.isFocused()) {
      readReceipt.stopPrivateReading();
      return;
    }
    readReceipt.observePrivatePosts(floors, performance.now());
    recheckPrivateRead();
  });
  useEffect(recheckPrivateRead, [canObservePrivateRead, lastPrivateRead, recheckPrivateRead]);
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
  const fallbackTopic =
    item.target.type === 'topic' || item.target.type === 'topic-post' ? parseForumTopicLink(item.target.url) : null;
  const detailTopic = !detailQuery.isError && detailQuery.data?.topic;
  const convertedTopic =
    canAccessSource &&
    item.source === 'linuxdo' &&
    item.target.type === 'private-conversation' &&
    detailQuery.error &&
    'reason' in detailQuery.error &&
    detailQuery.error.reason === 'private-topic-now-public' &&
    'topicId' in detailQuery.error &&
    detailQuery.error.topicId === item.target.conversationId
      ? parseForumTopicLink(`https://linux.do/t/${item.target.conversationId}`)
      : null;
  const targetTopic = detailTopic || convertedTopic || (fallbackTopic ? { ...fallbackTopic, title: item.title } : null);
  const targetCommentId = item.target.type === 'topic-post' ? Number(item.target.postId) : 0;
  const location =
    item.target.type === 'topic-post' &&
    ((Number.isSafeInteger(targetCommentId) && targetCommentId > 0) || item.target.postNumber)
      ? topicLocationForReply(item.source, {
          ...(Number.isSafeInteger(targetCommentId) && targetCommentId > 0 ? { commentId: targetCommentId } : {}),
          ...(item.target.postNumber ? { floor: item.target.postNumber } : {})
        })
      : undefined;
  const openExternalUrl = useCallback(
    (url: string) => {
      if (navigation.isFocused()) return openHttpUrl(url, notify, WebBrowser.openBrowserAsync);
    },
    [navigation, notify]
  );
  const setPolicyAcceptance = useLatestCallback((accepted: boolean) => {
    if (
      !policy ||
      !policyAccount ||
      !routeFocused ||
      !focusManager.isFocused() ||
      !canAccessSource ||
      detailQuery.isError ||
      readDiscoursePolicyWriteBlock(queryClient, policyAccount, policy) ||
      policies.hasRequest() ||
      (accepted ? !policy.canAccept : !policy.canRevoke)
    )
      return;
    const run = policies.claim({ scope: policyScope, busyDuringConfirmation: false });
    if (!run) return;
    const controller = run.controller;
    const current = () => policies.owns(run);
    const submit = async () => {
      if (readDiscoursePolicyWriteBlock(queryClient, policyAccount, policy)) {
        policies.cancelRun(run);
        return;
      }
      if (!policies.beginSend(run)) return;
      setPolicyError('');
      try {
        const result = await gateway.setPolicyAcceptance(item, policy, accepted, identityKey, controller.signal, () => {
          if (!current() || readDiscoursePolicyWriteBlock(queryClient, policyAccount, policy)) {
            throw new Error('公告状态已变化，请刷新后重试');
          }
        });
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
      let awaitingConfirmation = true;
      const cancelConfirmation = () => {
        if (!awaitingConfirmation) return;
        awaitingConfirmation = false;
        if (current()) {
          policies.cancelRun(run);
        }
      };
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
            onPress: () => {
              if (!awaitingConfirmation) return;
              awaitingConfirmation = false;
              void submit();
            }
          }
        ],
        { cancelable: true, onDismiss: cancelConfirmation }
      );
    }
  });
  const openTopic = useLatestCallback((linkedTopic?: Topic, linkedLocation?: TopicLocationTarget) => {
    if (!navigation.isFocused()) return;
    const topic = linkedTopic || targetTopic;
    if (topic)
      dispatchTopicRoute(() =>
        navigation.navigate('Topic', {
          topic:
            !linkedTopic && topic.source === 'linuxdo' && topic.isPrivateMessage
              ? { ...topic, privateMessageScope: { identityKey, sessionEpoch: replySessionEpoch } }
              : topic,
          location: linkedTopic ? linkedLocation : location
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
          messageHistory?.blocked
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
          void resetMessageHistory();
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
