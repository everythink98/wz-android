import { useCallback, useEffect, useRef } from 'react';
import { Linking } from 'react-native';
import { parseForumTopicDestination, parseInternalTopicOpenLink } from '@/domain/forum/links';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { isDiscourseAuthRedirectUrl } from '@/platform/network/discourseUserApiAuth';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { pushTopicRoute } from './appNavigation';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { diagnosticRef, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';

export type DiscourseAuthRedirectEvent = {
  id: number;
  origin: 'cold' | 'warm';
  url: string;
};

export type AppDeepLinkNavigationOptions = {
  onDiscourseAuthRedirect?: (event: DiscourseAuthRedirectEvent) => void;
  onInitialAuthDeepLinkSettled?: (hasAuthRedirect: boolean) => void;
};

type InitialUrlReadState = { phase: 'waiting' } | { phase: 'destination-seen' } | { phase: 'retired' };
type PendingDestination =
  { phase: 'empty' } | { phase: 'queued'; destination: RootStackParamList['Topic']; trace: DiagnosticTrace };

export function useAppDeepLinkNavigation(
  linking: Pick<typeof Linking, 'addEventListener' | 'getInitialURL'> = Linking,
  pushTopic: typeof pushTopicRoute = pushTopicRoute,
  options?: AppDeepLinkNavigationOptions
) {
  const pendingDestinationRef = useRef<PendingDestination>({ phase: 'empty' });
  const authRedirectSequenceRef = useRef(0);
  const onDiscourseAuthRedirectRef = useCommittedRef(options?.onDiscourseAuthRedirect);
  const onInitialAuthDeepLinkSettledRef = useCommittedRef(options?.onInitialAuthDeepLinkSettled);
  useEffect(() => {
    let initialRead: InitialUrlReadState = { phase: 'waiting' };
    const dispatchAuthRedirect = (url: string, origin: 'cold' | 'warm', trace: DiagnosticTrace) => {
      finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', state: 'applied' });
      onDiscourseAuthRedirectRef.current?.({
        id: ++authRedirectSequenceRef.current,
        origin,
        url: url.trim()
      });
    };
    const openUrl = (url: string | null | undefined, origin: 'cold' | 'warm', trace: DiagnosticTrace) => {
      if (url && isDiscourseAuthRedirectUrl(url)) {
        dispatchAuthRedirect(url, origin, trace);
        return;
      }
      const destination = url ? parseInternalTopicOpenLink(url) || parseForumTopicDestination(url) : null;
      if (!destination) {
        finishDiagnosticTrace(trace, url ? 'blocked' : 'noop', { reason: url ? 'unsupported' : 'not_ready' });
        return;
      }
      if (initialRead.phase !== 'retired') initialRead = { phase: 'destination-seen' };
      const previous = pendingDestinationRef.current;
      pendingDestinationRef.current = { phase: 'empty' };
      if (previous.phase === 'queued') finishDiagnosticTrace(previous.trace, 'stale', { reason: 'superseded' });
      markDiagnosticStage(trace, 'parse', {
        source: destination.topic.source,
        topicRef: diagnosticRef('topic', `${destination.topic.source}:${destination.topic.id}`),
        hasTargetReply: destination.location?.kind === 'reply'
      });
      let applied: boolean;
      try {
        applied = pushTopic(destination);
      } catch (error) {
        finishDiagnosticTrace(trace, 'failure', { reason: 'unknown' });
        throw error;
      }
      if (!applied) {
        pendingDestinationRef.current = { phase: 'queued', destination, trace };
        markDiagnosticStage(trace, 'guard', { state: 'queued', reason: 'not_ready' });
      } else finishDiagnosticTrace(trace, 'success', { state: 'applied' });
    };
    const subscription = linking.addEventListener('url', ({ url }) =>
      openUrl(url, 'warm', beginDiagnosticTrace('navigation', 'deep-link', { origin: 'warm' }))
    );
    const trace = beginDiagnosticTrace('navigation', 'deep-link', { origin: 'cold' });
    void linking
      .getInitialURL()
      .then((url) => {
        if (initialRead.phase === 'retired') {
          finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
          return;
        }
        if (url && isDiscourseAuthRedirectUrl(url)) {
          dispatchAuthRedirect(url, 'cold', trace);
          onInitialAuthDeepLinkSettledRef.current?.(true);
          return;
        }
        onInitialAuthDeepLinkSettledRef.current?.(false);
        if (initialRead.phase === 'destination-seen') {
          finishDiagnosticTrace(trace, 'stale', { reason: 'superseded' });
          return;
        }
        openUrl(url, 'cold', trace);
      })
      .catch(() => {
        if (initialRead.phase !== 'retired') {
          onInitialAuthDeepLinkSettledRef.current?.(false);
        }
        finishDiagnosticTrace(trace, 'failure', { reason: 'unknown' });
      });
    return () => {
      initialRead = { phase: 'retired' };
      subscription.remove();
      finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
      if (pendingDestinationRef.current.phase === 'queued')
        finishDiagnosticTrace(pendingDestinationRef.current.trace, 'canceled', { reason: 'canceled' });
      pendingDestinationRef.current = { phase: 'empty' };
    };
  }, [linking, onDiscourseAuthRedirectRef, onInitialAuthDeepLinkSettledRef, pushTopic]);

  return useCallback(() => {
    const pending = pendingDestinationRef.current;
    if (pending.phase === 'empty') return;
    pendingDestinationRef.current = { phase: 'empty' };
    let applied: boolean;
    try {
      applied = pushTopic(pending.destination);
    } catch (error) {
      finishDiagnosticTrace(pending.trace, 'failure', { reason: 'unknown' });
      throw error;
    }
    finishDiagnosticTrace(pending.trace, applied ? 'success' : 'blocked', {
      state: applied ? 'applied' : 'queued',
      ...(applied ? {} : { reason: 'not_ready' })
    });
  }, [pushTopic]);
}
